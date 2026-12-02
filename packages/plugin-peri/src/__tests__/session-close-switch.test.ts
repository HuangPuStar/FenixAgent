import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { createAcpServer } from "acp-link";
import { AcpDispatcher, createAcpSessionState } from "acp-link/acp-dispatcher";
import { spawnAcpAgent } from "acp-link/client/acp-spawn-helper";
import type { AgentCapabilities } from "acp-link/types";
import { createPeriSessionPolicy } from "../acp/peri-session-policy";

/** 只保留测试所观察的协议字段，避免断言 SDK 内部实现。 */
interface Reply {
  id?: string;
  type?: string;
  result?: { sessionId?: string; stopReason?: string };
  error?: { message: string };
  payload?: { jsonrpc?: string };
  method?: string;
}

interface Harness {
  call(method: string, params?: Record<string, unknown>): Promise<Reply>;
  close(): Promise<void>;
  waitForPrompt(): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];
const fixture = fileURLToPath(new URL("./fixtures/session-close-agent.ts", import.meta.url));

/** 等待真实 SDK/stdio 完成，超时保留当前测试阶段。 */
async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("会话切换协议响应超时");
    await Bun.sleep(5);
  }
}

/** 本地走 WS server，远端走同一生产 handler 使用的 SDK 与 dispatcher。 */
async function createHarness(mode: "local" | "remote", args: string[] = []): Promise<Harness> {
  const messages: Reply[] = [];
  const policy = createPeriSessionPolicy();
  let send: (request: Record<string, unknown>) => Promise<void> | void;
  let close: () => Promise<void>;
  if (mode === "local") {
    type Socket = { readyState: number; send(data: string): void; close(): void; ping(): void };
    let handlers: { open(ws: Socket): void; message(ws: Socket, data: string): void } | undefined;
    const serve = spyOn(Bun, "serve").mockImplementation(((options: { websocket: typeof handlers }) => {
      handlers = options.websocket;
      return { port: 0, stop() {}, reload() {} };
    }) as unknown as typeof Bun.serve);
    let server: ReturnType<typeof createAcpServer>;
    try {
      server = createAcpServer({
        ...policy,
        port: 0,
        host: "127.0.0.1",
        command: process.execPath,
        args: [fixture, ...args],
        cwd: process.cwd(),
      });
    } finally {
      serve.mockRestore();
    }
    if (!handlers) throw new Error("WebSocket handlers were not registered");
    const socket = { readyState: 1, send: (data: string) => messages.push(JSON.parse(data)), close() {}, ping() {} };
    const websocket = handlers;
    websocket.open(socket);
    websocket.message(socket, JSON.stringify({ type: "connect" }));
    await until(() => messages.some((m) => m.type === "status"));
    send = (request) => websocket.message(socket, JSON.stringify(request));
    close = () => server.close();
  } else {
    const agent = await spawnAcpAgent(process.execPath, [fixture, ...args], process.cwd(), undefined, (message) => {
      const notification = message as { method?: string; params?: Record<string, unknown> };
      if (notification.method && notification.params)
        policy.onAgentNotification(notification.method, notification.params);
      messages.push(message as Reply);
    });
    const state = createAcpSessionState();
    state.connection = policy.adaptConnection(agent.connection);
    state.agentCapabilities = agent.capabilities as AgentCapabilities;
    const dispatcher = new AcpDispatcher(state, {
      createSessionOperations: policy.createSessionOperations,
      send: (message) => messages.push(message as Reply),
    });
    send = (request) => dispatcher.handleMessage(request);
    close = async () => {
      if (agent.process.exitCode === null) {
        agent.process.stdin?.end();
        await agent.connection.closed;
      }
    };
  }
  cleanups.push(close);
  let sequence = 0;
  return {
    async call(method, params = {}) {
      const id = `switch-${++sequence}`;
      await send({ jsonrpc: "2.0", id, method, params });
      await until(() => messages.some((message) => message.id === id));
      const reply = messages.find((message) => message.id === id);
      if (!reply) throw new Error("会话响应丢失");
      return reply;
    },
    close,
    waitForPrompt: () =>
      until(() =>
        messages.some((message) => message.method === "session/update" || message.payload?.jsonrpc === "2.0"),
      ),
  };
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

describe.each(["local", "remote"] as const)("%s 单连接会话切换", (mode) => {
  // Peri 5 要求关闭当前 attachment 后才允许新建、加载或恢复另一个会话。
  test("新建和历史会话切换后仍可继续对话", async () => {
    const h = await createHarness(mode);
    const first = await h.call("session/new");
    const firstId = first.result?.sessionId;
    expect(firstId).toBeDefined();
    const second = await h.call("session/new");
    expect(second.error).toBeUndefined();
    expect(second.result?.sessionId).not.toBe(firstId);
    expect(await h.call("session/load", { sessionId: firstId })).toMatchObject({ result: { sessionId: firstId } });
    expect(await h.call("session/resume", { sessionId: second.result?.sessionId })).toMatchObject({
      result: { sessionId: second.result?.sessionId },
    });
    expect(await h.call("session/prompt", { sessionId: second.result?.sessionId, content: [] })).toMatchObject({
      result: { stopReason: "end_turn" },
    });
  });

  // 同会话刷新不能关闭正在复用的 attachment，关闭失败也不能继续切换或污染后续重试。
  test("同会话恢复不关闭，关闭失败保留旧会话且可重试", async () => {
    const h = await createHarness(mode, ["--reject-close-once"]);
    const first = await h.call("session/new");
    const sessionId = first.result?.sessionId;
    expect(await h.call("session/resume", { sessionId })).toMatchObject({ result: { sessionId } });
    expect(await h.call("session/load", { sessionId })).toMatchObject({ result: { sessionId } });
    for (const method of ["session/load", "session/resume"]) {
      expect((await h.call(method, { sessionId: "" })).error?.message).toContain("Invalid sessionId");
    }
    const failed = await h.call("session/new");
    expect(failed.error?.message).toContain("close refused");
    expect(await h.call("session/prompt", { sessionId, content: [] })).toMatchObject({
      result: { stopReason: "end_turn" },
    });
    const retry = await h.call("session/new");
    expect(retry.error).toBeUndefined();
    expect(retry.result?.sessionId).not.toBe(sessionId);
  });

  // 未声明关闭能力的引擎继续沿用原有会话协议，不接收额外的 session/close。
  test("未声明 close 能力的引擎保持原有切换行为", async () => {
    const h = await createHarness(mode, ["--legacy"]);
    const first = await h.call("session/new");
    const second = await h.call("session/new");
    expect(second.error).toBeUndefined();
    expect(second.result?.sessionId).not.toBe(first.result?.sessionId);
  });

  // 并发新建必须按同一物理连接串行准入，避免两个请求同时占用 attachment。
  test("串行处理同一连接上的并发切换", async () => {
    const h = await createHarness(mode);
    const results = await Promise.all([h.call("session/new"), h.call("session/new"), h.call("session/new")]);
    for (const result of results) expect(result.error).toBeUndefined();
    expect(new Set(results.map((result) => result.result?.sessionId)).size).toBe(3);
  });

  // 会话切换必须等待完整回复；显式目标会话即使已被另一次 new 替换，也应无回放恢复。
  test("并发新建不打断回复，交错 prompt 恢复自己的 attachment", async () => {
    const h = await createHarness(mode);
    const first = (await h.call("session/new")).result?.sessionId;
    const second = (await h.call("session/new")).result?.sessionId;
    const reply = h.call("session/prompt", { sessionId: first, content: [{ type: "text", text: "hold" }] });
    await h.waitForPrompt();
    const next = h.call("session/new");
    expect(await reply).toMatchObject({ result: { stopReason: "end_turn" } });
    expect((await next).error).toBeUndefined();
    expect(await h.call("session/prompt", { sessionId: second, content: [] })).toMatchObject({
      result: { stopReason: "end_turn" },
    });
  });

  // 排队任务取消应立即收口，不能向 Agent 发 cancel 干扰另一个正在运行的 turn。
  test("排队 prompt 可取消且不影响当前回复", async () => {
    const h = await createHarness(mode);
    const first = (await h.call("session/new")).result?.sessionId;
    const second = (await h.call("session/new")).result?.sessionId;
    const active = h.call("session/prompt", { sessionId: first, content: [{ type: "text", text: "hold" }] });
    await h.waitForPrompt();
    const queued = h.call("session/prompt", { sessionId: second, content: [] });
    expect(await h.call("session/cancel", { sessionId: second })).toMatchObject({ result: { cancelled: true } });
    expect(await queued).toMatchObject({ result: { stopReason: "cancelled" } });
    expect(await active).toMatchObject({ result: { stopReason: "end_turn" } });
    expect(await h.call("session/prompt", { sessionId: first, content: [] })).toMatchObject({
      result: { stopReason: "end_turn" },
    });
  });
});
