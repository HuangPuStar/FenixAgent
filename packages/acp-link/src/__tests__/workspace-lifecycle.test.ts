import { afterEach, beforeEach, expect, test } from "bun:test";
import type { EventEmitter } from "node:events";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentLaunchSpec } from "@fenix/plugin-sdk";
import { handleFileOp } from "../client/file-operations";
import { type EngineHandler, InstanceManager } from "../client/instance-manager";
import { getWorkspaceSync, initRegistry, unregisterWorkspace } from "../client/workspace-registry";

let root: string;
let manager: InstanceManager;
let handler: EngineHandler;
let spec: AgentLaunchSpec;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ce-shared-"));
  await initRegistry(root);
  spec = {
    organizationId: "org",
    userId: "user",
    environmentId: crypto.randomUUID(),
    env: {},
    agent: { name: "agent", prompt: "" },
    model: { provider: "test", protocol: "openai", model: "test", baseUrl: "", apiKey: "" },
    skills: [],
    mcpServers: [],
  };
  handler = {
    async prepareWorkspace() {},
    async startInstance() {
      return { capabilities: {} };
    },
  };
  manager = new InstanceManager({ peri: handler }, root);
});

afterEach(async () => {
  await manager.cleanSlate();
  await rm(root, { recursive: true, force: true });
});

const prepare = (id: string, generation = 1, launch = spec) => manager.prepare(id, launch, "peri", generation, "epoch");
async function start(id: string) {
  await prepare(id);
  await manager.start(id, () => {});
}
function file(operation: string, environmentId = spec.environmentId) {
  return handleFileOp({
    type: "file_op",
    request_id: crypto.randomUUID(),
    operation,
    params: {
      environmentId,
      ...(operation === "upload" ? { dir: "user", files: [{ name: "sample.txt", content: "aGVsbG8=" }] } : {}),
    },
  });
}
async function disk() {
  return JSON.parse(await readFile(join(root, ".workspace-registry.json"), "utf8")) as Record<string, string>;
}

// 回收后台实例不能让 Web 取树和 API 上传同时失效，也不能靠自愈掩盖误注销。
test("共享环境只在最后一个实例停止时注销", async () => {
  await start("api");
  await start("chat");
  await manager.stop("api", 1, "epoch");
  const workspace = join(root, "org", "user", spec.environmentId!);
  expect(getWorkspaceSync(spec.environmentId!)).toBe(workspace);
  expect((await disk())[spec.environmentId!]).toBe(workspace);
  expect((await file("upload")).status).toBe("ok");
  expect(await readFile(join(workspace, "user/sample.txt"), "utf8")).toBe("hello");
  expect(await file("tree")).toMatchObject({
    status: "ok",
    data: { paths: expect.arrayContaining(["user/sample.txt"]) },
  });
  await manager.stop("chat");
  expect((await disk())[spec.environmentId!]).toBeUndefined();
  expect((await file("tree")).status).toBe("error");
});

// prepare 的异步窗口也持有工作区，停止旧实例时新实例尚未进入已准备集合。
test("准备与停止交错时保护在途持有者", async () => {
  await start("old");
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  handler.prepareWorkspace = async () => {
    entered.resolve();
    await resume.promise;
  };
  const pending = prepare("new");
  await entered.promise;
  try {
    await manager.stop("old");
    expect(getWorkspaceSync(spec.environmentId!)).not.toBeNull();
  } finally {
    resume.resolve();
    await pending;
  }
  expect((await file("tree")).status).toBe("ok");
});

// 丢失映射后仅从已启动实例重建，不能使用文件请求参数构造其他环境的路径。
test("并发取树和上传在同一请求内恢复映射，停止后不能复活", async () => {
  await prepare("a");
  await unregisterWorkspace(spec.environmentId!);
  expect((await file("tree")).status).toBe("error");
  await manager.start("a", () => {});
  await unregisterWorkspace(spec.environmentId!);
  const results = await Promise.all([file("tree"), file("upload"), file("tree", "unknown")]);
  expect(results.map((r) => r.status)).toEqual(["ok", "ok", "error"]);
  expect((await disk())[spec.environmentId!]).toBe(join(root, "org", "user", spec.environmentId!));
  await manager.stop("a");
  expect((await file("tree")).status).toBe("error");
});

// 首次失败和在线刷新失败的释放语义不同，不能泄漏或提前释放占用。
test("准备失败回滚本次占用，失败刷新不影响原实例", async () => {
  handler.prepareWorkspace = async () => {
    throw new Error("failed prepare");
  };
  await expect(prepare("initial")).rejects.toThrow("failed prepare");
  expect(getWorkspaceSync(spec.environmentId!)).toBeNull();
  handler.prepareWorkspace = async () => {};
  await start("a");
  await prepare("a");
  handler.prepareWorkspace = async () => {
    throw new Error("failed refresh");
  };
  await expect(prepare("a")).rejects.toThrow("failed refresh");
  await expect(prepare("b")).rejects.toThrow("failed refresh");
  expect((await file("tree")).status).toBe("ok");
  await manager.stop("a");
  expect(getWorkspaceSync(spec.environmentId!)).toBeNull();
});

// 同一环境的不同归属必须在写入 workspace 配置前拒绝。
test("跨用户和跨组织的映射冲突不覆盖原目录", async () => {
  await start("a");
  for (const other of [{ userId: "another" }, { organizationId: "another" }]) {
    await expect(prepare("b", 1, { ...spec, ...other })).rejects.toThrow();
  }
  expect((await disk())[spec.environmentId!]).toBe(join(root, "org", "user", spec.environmentId!));
});

// 同实例并发刷新、换代、重复停止不能给共享环境多留一个持有者。
test("换代拒绝迟到 stop，多环境 cleanSlate 后磁盘无残留", async () => {
  await Promise.all([prepare("a"), prepare("a")]);
  await prepare("a", 2);
  await expect(manager.stop("a", 1, "epoch")).rejects.toThrow("fence mismatch");
  await prepare("b");
  await Promise.all([manager.stop("b"), manager.stop("b")]);
  expect(getWorkspaceSync(spec.environmentId!)).not.toBeNull();
  await Promise.all(
    Array.from({ length: 8 }, (_, i) => prepare(`other${i}`, 1, { ...spec, environmentId: `other${i}` })),
  );
  await manager.cleanSlate();
  expect(Object.keys(await disk())).toEqual([]);
});

// epoch 切换不能漏掉正在异步准备的旧实例。
test("清场等待在途 prepare 并清理其映射", async () => {
  const pending = prepare("late");
  const cleaning = manager.cleanSlate();
  await expect(pending).rejects.toThrow("cancelled");
  await cleaning;
  expect(manager.hasInstance("late")).toBe(false);
  expect(getWorkspaceSync(spec.environmentId!)).toBeNull();
});

// 引擎启动失败时必须释放准备阶段的占用，其他实例停止后不能留下映射。
test("引擎启动失败只清理自己的映射引用", async () => {
  await start("chat");
  await prepare("broken");
  handler.startInstance = async () => {
    throw new Error("start failed");
  };
  await expect(manager.start("broken", () => {})).rejects.toThrow("start failed");
  expect((await file("tree")).status).toBe("ok");
  await manager.stop("chat");
  expect(getWorkspaceSync(spec.environmentId!)).toBeNull();
});

// 引擎退出后清除该代持有者，不依赖主服务再发送一次 stop。
test("子进程意外退出不能留下失效的共享引用", async () => {
  await start("other");
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: "pipe" });
  handler.startInstance = async ({ state }) => {
    state.process = child;
    return { capabilities: {} };
  };
  await start("child");
  // Bun 的子进程类型未包含运行时提供的 Node 事件接口。
  const events = child as unknown as Pick<EventEmitter, "once">;
  const exited = new Promise<void>((resolve) => events.once("exit", () => resolve()));
  child.stdin.end();
  await exited;
  await manager.stop("other");
  expect(getWorkspaceSync(spec.environmentId!)).toBeNull();
});

// 排队中的启动按实际代次校验；重复投递不能再派生一个进程。
test("拒绝旧代 start，同代并发启动复用同一结果", async () => {
  let starts = 0;
  handler.startInstance = async () => ({ capabilities: { attempt: ++starts } });
  await prepare("a", 2);
  await expect(manager.start("a", () => {}, 1, "epoch")).rejects.toThrow("fence mismatch");
  const results = await Promise.all([
    manager.start("a", () => {}, 2, "epoch"),
    manager.start("a", () => {}, 2, "epoch"),
  ]);
  expect(results.map((r) => r.capabilities.attempt)).toEqual([1, 1]);
});

// 通过暂时移走注册目录模拟持久化失败，重试必须清除之前写入的旧映射。
test("注销落盘失败后再次停止能完成清理", async () => {
  await start("a");
  await rename(root, `${root}-offline`);
  try {
    await expect(manager.stop("a")).rejects.toThrow();
  } finally {
    await rename(`${root}-offline`, root);
  }
  await manager.stop("a");
  await initRegistry(root);
  expect(getWorkspaceSync(spec.environmentId!)).toBeNull();
});

// 并发恢复需共享失败结果，存储恢复后允许同一实例重新登记。
test("自愈写盘失败不会留下假成功的内存映射", async () => {
  await start("a");
  await unregisterWorkspace(spec.environmentId!);
  await rename(root, `${root}-offline`);
  try {
    const results = await Promise.all([file("tree"), file("tree")]);
    expect(results.map((result) => result.status)).toEqual(["error", "error"]);
  } finally {
    await rename(`${root}-offline`, root);
  }
  expect((await file("tree")).status).toBe("ok");
  expect((await disk())[spec.environmentId!]).toBeDefined();
});

// 迟到的旧代 prepare 不能反向停止已在提供文件服务的新代实例。
test("同一服务世代拒绝回退到旧 runtime", async () => {
  await prepare("a", 2);
  await manager.start("a", () => {}, 2, "epoch");
  await expect(prepare("a", 1)).rejects.toThrow("fence mismatch");
  expect(manager.getRuntimeFence("a")).toEqual({ runtimeGeneration: 2, serverEpoch: "epoch" });
  expect((await file("tree")).status).toBe("ok");
});
