import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentLaunchSpec } from "@fenix/plugin-sdk";
import { handleFileOp } from "../client/file-operations";
import { type EngineHandler, InstanceManager } from "../client/instance-manager";
import {
  acquireWorkspace,
  getWorkspaceSync,
  initRegistry,
  recoverWorkspace,
  registerWorkspace,
  unregisterWorkspace,
} from "../client/workspace-registry";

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

// 首个运行实例失效时，同一环境仍在运行的其他实例应让等待中的文件操作一次成功。
test.each(["释放引用", "进程退出"])("自愈写入期间首个实例%s，其他运行实例接续取树和上传", async (reason) => {
  const id = spec.environmentId!;
  const first = acquireWorkspace(id, root);
  const remaining = acquireWorkspace(id, root);
  first.running = true;
  remaining.running = true;
  try {
    const requests = Promise.all([file("tree"), file("upload")]);
    if (reason === "释放引用") await first.release();
    else first.running = false;
    expect((await requests).map((result) => result.status)).toEqual(["ok", "ok"]);
    expect(await readFile(join(root, "user/sample.txt"), "utf8")).toBe("hello");
    expect(getWorkspaceSync(id)).toBe(root);
    expect((await disk())[id]).toBe(root);
  } finally {
    await first.release();
    await remaining.release();
  }
  expect((await disk())[id]).toBeUndefined();
});

// 全部引用释放后再用同一路径启动属于新的持有关系，不能授权旧请求继续执行。
test("自愈期间最后一个实例退出，同路径新实例不接续旧请求", async () => {
  const id = spec.environmentId!;
  const old = acquireWorkspace(id, root);
  old.running = true;
  const recovering = recoverWorkspace(id);
  const releasing = old.release();
  const current = acquireWorkspace(id, root);
  current.running = true;
  try {
    const [result] = await Promise.all([recovering, releasing, registerWorkspace(id, root)]);
    expect(result).toBeNull();
    expect(getWorkspaceSync(id)).toBe(root);
    expect((await disk())[id]).toBe(root);
  } finally {
    await current.release();
  }
});

// 准备中的实例仍持有同一集合，不能代替已停止的运行实例授权恢复。
test.each(["释放引用", "进程退出"])("自愈写入期间%s，不返回或留存失效映射", async (reason) => {
  const id = spec.environmentId!;
  const live = acquireWorkspace(id, root);
  const preparing = acquireWorkspace(id, root);
  live.running = true;
  try {
    const recovering = recoverWorkspace(id);
    if (reason === "释放引用") await live.release();
    else live.running = false;
    expect(await recovering).toBeNull();
    expect(getWorkspaceSync(id)).toBeNull();
    expect((await disk())[id]).toBeUndefined();
  } finally {
    await live.release();
    await preparing.release();
  }
});

// 新实例尚未启动，不能依赖再次自愈来掩盖对其同路径登记的误删。
test.each(["成功", "失败"])("旧自愈写入%s后保留并发登记的同路径映射", async (result) => {
  const id = spec.environmentId!;
  const live = acquireWorkspace(id, root);
  live.running = true;
  const failure = new Error("recovery rename failed");
  const renameSpy = result === "失败" ? spyOn(fs, "rename").mockRejectedValueOnce(failure) : undefined;
  const recovering = recoverWorkspace(id);
  const preparing = acquireWorkspace(id, root);
  try {
    const registration = registerWorkspace(id, root);
    await live.release();
    const [recovered, registered] = await Promise.allSettled([recovering, registration]);
    expect(registered.status).toBe("fulfilled");
    if (result === "失败") expect(recovered).toEqual({ status: "rejected", reason: failure });
    else expect(recovered).toEqual({ status: "fulfilled", value: null });
    expect(getWorkspaceSync(id)).toBe(root);
    expect((await disk())[id]).toBe(root);
  } finally {
    renameSpy?.mockRestore();
    await preparing.release();
  }
});

// 仍然有效的文件请求不应因另一实例刷新同路径而短暂失败。
test("自愈期间同路径重新登记，原实例仍在运行时请求成功", async () => {
  const id = spec.environmentId!;
  const live = acquireWorkspace(id, root);
  live.running = true;
  try {
    const [recovered] = await Promise.all([recoverWorkspace(id), registerWorkspace(id, root)]);
    expect(recovered).toBe(root);
    expect(getWorkspaceSync(id)).toBe(root);
  } finally {
    await live.release();
  }
});

// 不同环境共用一份快照，后续写入不能把已失败的自愈映射带回磁盘。
test("自愈失败后其他环境的排队写入不保留无效映射", async () => {
  const id = spec.environmentId!;
  const live = acquireWorkspace(id, root);
  live.running = true;
  const renameSpy = spyOn(fs, "rename").mockRejectedValueOnce(new Error("recovery rename failed"));
  try {
    const [recovered, registered] = await Promise.allSettled([recoverWorkspace(id), registerWorkspace("other", root)]);
    expect(recovered.status).toBe("rejected");
    expect(registered.status).toBe("fulfilled");
    expect(getWorkspaceSync(id)).toBeNull();
    expect(await disk()).toEqual({ other: root });
  } finally {
    renameSpy.mockRestore();
    await live.release();
    await unregisterWorkspace("other");
  }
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
