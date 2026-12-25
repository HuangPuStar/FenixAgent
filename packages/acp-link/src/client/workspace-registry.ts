import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const REGISTRY_FILENAME = ".workspace-registry.json";
const cache = new Map<string, string>();
let registryPath: string | null = null;
let pendingWrite = Promise.resolve();
let writeFailed = false;
const recoveries = new Map<string, Promise<string | null>>();

/** 每代实例独占一个引用，准备中保护映射，成功启动后才可作为恢复依据。 */
export interface WorkspaceLease {
  readonly workspace: string;
  running: boolean;
  release(): Promise<void>;
}

const owners = new Map<string, Set<WorkspaceLease>>();

/** 只恢复路径，进程重启前的实例不能作为活跃持有者。 */
export async function initRegistry(workspaceRoot: string): Promise<void> {
  const path = join(workspaceRoot, REGISTRY_FILENAME);
  await pendingWrite;
  registryPath = path;
  let entries: [string, unknown][] = [];
  try {
    entries = Object.entries(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  cache.clear();
  writeFailed = false;
  for (const [envId, workspace] of entries) {
    if (typeof workspace === "string" && workspace) cache.set(envId, workspace);
  }
}

/** 必须在异步准备之前占用。同一环境的文件协议只有一个路径槽位，禁止覆盖其他归属。 */
export function acquireWorkspace(environmentId: string, workspace: string): WorkspaceLease {
  const leases = owners.get(environmentId) ?? new Set<WorkspaceLease>();
  const existing = leases.values().next().value?.workspace ?? cache.get(environmentId);
  if (existing !== undefined && existing !== workspace) throw new Error("Workspace ownership mismatch");
  const lease: WorkspaceLease = {
    workspace,
    running: false,
    async release() {
      if (!leases.delete(lease) || leases.size > 0) return;
      owners.delete(environmentId);
      await unregisterWorkspace(environmentId);
    },
  };
  leases.add(lease);
  owners.set(environmentId, leases);
  return lease;
}

/** 同步更新内存，磁盘写入按变更顺序提交。 */
export async function registerWorkspace(environmentId: string, workspace: string): Promise<void> {
  // 同路径重新登记也会接管映射，旧自愈任务不再有权回滚。
  recoveries.delete(environmentId);
  cache.set(environmentId, workspace);
  await flushToDisk();
}

/** 注销映射同时持久化，实例持有关系独立于可重建的缓存。 */
export async function unregisterWorkspace(environmentId: string): Promise<void> {
  recoveries.delete(environmentId);
  cache.delete(environmentId);
  await flushToDisk();
}

/** 查询已登记路径，不触发修复。 */
export function getWorkspaceSync(environmentId: string): string | null {
  return recoveries.has(environmentId) ? null : (cache.get(environmentId) ?? null);
}

function runningWorkspace(leases: Set<WorkspaceLease>): string | null {
  for (const lease of leases) {
    if (lease.running) return lease.workspace;
  }
  return null;
}

/** 映射缺失时只接受仍在运行的实例保存的可信路径，不从请求推导目录。 */
export async function recoverWorkspace(environmentId: string): Promise<string | null> {
  const pending = recoveries.get(environmentId);
  if (pending) return pending;
  const leases = owners.get(environmentId);
  if (!leases) return null;
  const workspace = runningWorkspace(leases);
  if (workspace === null) return null;
  cache.set(environmentId, workspace);
  const recovery: Promise<string | null> = flushToDisk()
    .then(
      async () => {
        // 写盘期间允许同组运行实例接续请求，但全部释放后重建的同路径映射属于新一组。
        if (owners.get(environmentId) !== leases || runningWorkspace(leases) !== workspace) {
          if (recoveries.get(environmentId) === recovery) await unregisterWorkspace(environmentId);
          return null;
        }
        if (recoveries.get(environmentId) !== recovery) {
          return getWorkspaceSync(environmentId) === workspace ? workspace : null;
        }
        console.warn(`[workspace-registry] recovered environment=${environmentId}`);
        return workspace;
      },
      // 直接处理写入拒绝，确保下一份跨环境快照取值前已完成回滚。
      (error: unknown) => {
        if (recoveries.get(environmentId) === recovery) cache.delete(environmentId);
        throw error;
      },
    )
    .finally(() => {
      if (recoveries.get(environmentId) === recovery) recoveries.delete(environmentId);
    });
  recoveries.set(environmentId, recovery);
  return recovery;
}

/** 进程已退出时也必须允许 stop 和清场重试失败的注销写入。 */
export async function retryWorkspacePersistence(): Promise<void> {
  await pendingWrite;
  if (writeFailed) await flushToDisk();
}

function flushToDisk(): Promise<void> {
  const path = registryPath;
  if (!path) return Promise.resolve();
  // 不同环境共享一份快照。队列内取最新状态，原子替换防止读到半份 JSON。
  const write = pendingWrite.then(async () => {
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(Object.fromEntries(cache), null, 2)}\n`, { mode: 0o600, flag: "wx" });
      await rename(temp, path);
      writeFailed = false;
    } finally {
      await rm(temp, { force: true });
    }
  });
  pendingWrite = write.catch((error) => {
    writeFailed = true;
    console.error("[workspace-registry] persistence failed", error);
  });
  return write;
}
