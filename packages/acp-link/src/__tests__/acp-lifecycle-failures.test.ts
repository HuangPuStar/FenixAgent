import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createCcbHandler } from "@fenix/ccb";
import { createClaudeCodeHandler } from "@fenix/claude-code";
import { createOpencodeHandler } from "@fenix/opencode";
import { createPeriHandler } from "@fenix/peri";
import type { AgentLaunchSpec } from "@fenix/plugin-sdk";
import { type EngineHandler, InstanceManager } from "../client/instance-manager";
import { getWorkspaceSync, initRegistry, recoverWorkspace, unregisterWorkspace } from "../client/workspace-registry";
import * as processStop from "../stop-agent-process";

let root: string;
let spec: AgentLaunchSpec;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "acp-lifecycle-"));
  await initRegistry(root);
  spec = {
    organizationId: "org",
    userId: "user",
    environmentId: crypto.randomUUID(),
    env: {},
    agent: { name: "test", prompt: "" },
    model: { provider: "test", protocol: "openai", model: "test", baseUrl: "", apiKey: "" },
    skills: [],
    mcpServers: [],
  };
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

// 初始化失败且无法确认退出时，禁止重启、恢复映射或提前确认清场，直到重试确认退出。
test("ACP 握手失败后仍由同一实例管理未退出的进程", async () => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null,
  });
  child.stdin.once("data", () => child.stdout.end());
  const spawn = spyOn(childProcess, "spawn").mockImplementation((() => child) as unknown as typeof childProcess.spawn);
  const stop = spyOn(processStop, "stopAgentProcess").mockRejectedValue(new Error("exit unconfirmed"));
  const manager = new InstanceManager({ peri: { ...createPeriHandler("bun"), async prepareWorkspace() {} } }, root);
  const prepare = () => manager.prepare("a", spec, "peri", 1, "epoch");
  const start = () => manager.start("a", () => {}, 1, "epoch");
  try {
    await prepare();
    await expect(start()).rejects.toThrow(AggregateError);
    expect(manager.hasInstance("a")).toBe(true);
    expect(getWorkspaceSync(spec.environmentId!)).not.toBeNull();
    await expect(start()).rejects.toThrow("cleanup");
    await expect(prepare()).rejects.toThrow("cleanup");
    await expect(manager.cleanSlate()).rejects.toThrow("exit unconfirmed");
    await unregisterWorkspace(spec.environmentId!);
    expect(await recoverWorkspace(spec.environmentId!)).toBeNull();
    stop.mockRestore();
    child.exitCode = 1;
    await manager.stop("a", 1, "epoch");
    expect(manager.hasInstance("a")).toBe(false);
    await manager.cleanSlate();
  } finally {
    spawn.mockRestore();
    stop.mockRestore();
    child.exitCode = 1;
    child.stdin.end();
    child.stdout.end();
    await manager.cleanSlate();
  }
});

const engines = [
  ["peri", createPeriHandler, ".claude", "stop"],
  ["opencode", createOpencodeHandler, ".opencode", "cleanSlate"],
  ["ccb", createCcbHandler, ".claude", "stop"],
  ["claude-code", createClaudeCodeHandler, ".claude", "cleanSlate"],
] as const;

for (const [engine, createHandler, runtimeDir, action] of engines) {
  // 模拟归档仅返回首段。取消必须打断响应读取、清除暂存并保留原有 skills。
  test(`${engine} 在下载中收到 ${action} 可退出并保留原目录`, async () => {
    const streaming = Promise.withResolvers<void>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1]));
              streaming.resolve();
            },
          }),
        );
      },
    });
    const manager = new InstanceManager({ [engine]: createHandler() }, root);
    const dir = join(root, "org", "user", spec.environmentId!, runtimeDir);
    const original = join(dir, "skills", "original");
    await mkdir(join(dir, "skills"), { recursive: true });
    await writeFile(original, "before");
    spec.skills = [{ name: "test", url: server.url.href }];
    const preparing = manager.prepare("a", spec, engine, 1, "epoch");
    const result = Promise.allSettled([preparing]);
    try {
      await Promise.race([streaming.promise, preparing]);
      await Bun.sleep(25);
      const stopping = action === "stop" ? manager.stop("a", 1, "epoch") : manager.cleanSlate();
      expect(await Promise.race([stopping.then(() => true), Bun.sleep(1000).then(() => false)])).toBe(true);
      expect((await result)[0].status).toBe("rejected");
      expect(await readFile(original, "utf8")).toBe("before");
      expect((await readdir(dir)).filter((name) => name.includes("-skills-"))).toEqual([]);
      expect(getWorkspaceSync(spec.environmentId!)).toBeNull();
    } finally {
      await server.stop(true);
      await result;
      await manager.cleanSlate();
    }
  });
}

// 迟到的旧代停止不能打断在线实例，新代停止应同时取消队列中更早提交的刷新并等清理完成。
test("同代停止取消正在进行和排队的刷新，忽略旧代取消", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const handler: EngineHandler = {
    async prepareWorkspace() {},
    async startInstance() {
      return { capabilities: {} };
    },
  };
  const manager = new InstanceManager({ peri: handler }, root);
  const prepare = () => manager.prepare("a", spec, "peri", 2, "epoch");
  await prepare();
  await manager.start("a", () => {});
  let aborted = false;
  let writes = 0;
  handler.prepareWorkspace = async (_dir, _spec, signal) => {
    entered.resolve();
    signal?.addEventListener(
      "abort",
      () => {
        aborted = true;
      },
      { once: true },
    );
    await release.promise;
    signal?.throwIfAborted();
    writes++;
  };
  const refresh = prepare();
  await entered.promise;
  const stale = manager.stop("a", 1, "epoch");
  const oldEpoch = manager.stop("a", 2, "old");
  const queued = prepare();
  const results = Promise.allSettled([refresh, stale, oldEpoch, queued]);
  try {
    expect(aborted).toBe(false);
    const stopping = manager.stop("a", 2, "epoch");
    expect(aborted).toBe(true);
    expect(getWorkspaceSync(spec.environmentId!)).not.toBeNull();
    release.resolve();
    await stopping;
    expect((await results).map((r) => r.status)).toEqual(["rejected", "rejected", "rejected", "rejected"]);
    expect(writes).toBe(0);
    expect(getWorkspaceSync(spec.environmentId!)).toBeNull();
  } finally {
    release.resolve();
    await results;
    await manager.cleanSlate();
  }
});

// 无停止指令时，准备超时也要终止工作、释放首次准备的引用。
test("准备超时不能留下可启动的实例", async () => {
  const handler: EngineHandler = {
    async prepareWorkspace(_dir, _spec, signal) {
      await new Promise<void>((resolve) => {
        signal?.addEventListener("abort", () => resolve(), { once: true });
        setTimeout(resolve, 500);
      });
    },
    async startInstance() {
      return { capabilities: {} };
    },
  };
  const manager = new InstanceManager({ peri: handler }, root, "peri", { prepareMs: 50 });
  try {
    await expect(manager.prepare("a", spec, "peri", 1, "epoch")).rejects.toThrow("timed out");
    expect(manager.hasInstance("a")).toBe(false);
    expect(getWorkspaceSync(spec.environmentId!)).toBeNull();
  } finally {
    await manager.cleanSlate();
  }
});

// 不可中断的写操作若未收尾，清场应有界返回失败，且后继任务必须仍在原队列中等待。
test("取消超时保留工作区和队列，写入收口后才能确认清场", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const manager = new InstanceManager(
    {
      peri: {
        async prepareWorkspace() {
          entered.resolve();
          await release.promise;
        },
        async startInstance() {
          return { capabilities: {} };
        },
      },
    },
    root,
    "peri",
    { cancelMs: 40 },
  );
  const pending = manager.prepare("a", spec, "peri", 1, "epoch");
  const result = Promise.allSettled([pending]);
  await entered.promise;
  try {
    const cleaning = manager.cleanSlate();
    const outcome = await Promise.race([
      cleaning.then(
        () => "confirmed",
        () => "failed",
      ),
      Bun.sleep(500).then(() => "blocked"),
    ]);
    expect(outcome).toBe("failed");
    expect(getWorkspaceSync(spec.environmentId!)).not.toBeNull();
  } finally {
    release.resolve();
    await result;
    await manager.cleanSlate();
  }
  expect((await result)[0].status).toBe("rejected");
  expect(getWorkspaceSync(spec.environmentId!)).toBeNull();
});
