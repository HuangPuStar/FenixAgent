import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { fileURLToPath } from "node:url";
import type * as acp from "@agentclientprotocol/sdk";
import { createAcpServer, type ServerConfig } from "acp-link";
import { createPeriSessionPolicy } from "../acp/peri-session-policy";

interface Reply {
  id?: string;
  type?: string;
  result?: { sessionId?: string; stopReason?: string };
  error?: { message: string };
  payload?: { connected?: boolean };
}

interface Socket {
  readyState: number;
  send(data: string): void;
  close(): void;
  ping(): void;
}

interface SocketHandlers {
  open(socket: Socket): void;
  message(socket: Socket, data: string): void;
  close(socket: Socket): void;
}

const cleanups: Array<() => Promise<void>> = [];
const fixture = fileURLToPath(new URL("./fixtures/session-close-agent.ts", import.meta.url));

/** 显式控制 SDK 调用完成，保证两个请求确实在同一连接上排队。 */
function createGate(): { ready: Promise<void>; release(): void } {
  let release = () => {};
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

/** 等待真实 stdio 的可观察结果，超时保留失败阶段。 */
async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("会话切换排队响应超时");
    await Bun.sleep(5);
  }
}

/** 只截取 WS 监听入口；会话生命周期、路由和 SDK/stdio 保持真实。 */
async function createHarness(adaptConnection: NonNullable<ServerConfig["adaptConnection"]>, args: string[] = []) {
  let handlers: SocketHandlers | undefined;
  const serve = spyOn(Bun, "serve").mockImplementation(((options: { websocket: SocketHandlers }) => {
    handlers = options.websocket;
    return { port: 0, stop() {}, reload() {} };
  }) as unknown as typeof Bun.serve);
  let server: ReturnType<typeof createAcpServer>;
  try {
    const policy = createPeriSessionPolicy();
    server = createAcpServer({
      ...policy,
      port: 0,
      host: "127.0.0.1",
      command: process.execPath,
      args: [fixture, ...args],
      cwd: process.cwd(),
      adaptConnection: (raw) => adaptConnection(policy.adaptConnection(raw)),
    });
  } finally {
    serve.mockRestore();
  }
  cleanups.push(() => server.close());
  if (!handlers) throw new Error("WebSocket handlers were not registered");
  const websocket = handlers;
  const messages = new Map<Socket, Reply[]>();
  let sequence = 0;
  const open = (): Socket => {
    const replies: Reply[] = [];
    const socket: Socket = {
      readyState: 1,
      send: (data) => replies.push(JSON.parse(data) as Reply),
      close() {},
      ping() {},
    };
    messages.set(socket, replies);
    websocket.open(socket);
    return socket;
  };
  const send = (socket: Socket, method: string, params: Record<string, unknown> = {}): string => {
    const id = `queue-${++sequence}`;
    websocket.message(socket, JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return id;
  };
  const reply = async (socket: Socket, id: string): Promise<Reply> => {
    await until(() => messages.get(socket)?.some((message) => message.id === id) === true);
    const result = messages.get(socket)?.find((message) => message.id === id);
    if (!result) throw new Error("会话响应丢失");
    return result;
  };
  const socket = open();
  websocket.message(socket, JSON.stringify({ type: "connect" }));
  await until(() => messages.get(socket)?.some((message) => message.payload?.connected === true) === true);
  return {
    socket,
    open,
    send,
    reply,
    call: (target: Socket, method: string, params: Record<string, unknown> = {}) =>
      reply(target, send(target, method, params)),
    disconnect(target: Socket) {
      target.readyState = 3;
      websocket.close(target);
    },
  };
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

describe("本地会话切换队列的连接与回滚边界", () => {
  // 已断开的排队调用不能关闭其他在线客户端仍在使用的 attachment。
  test.each(["session/new", "session/load", "session/resume"])("%s 排队后断开不会关闭在线会话", async (method) => {
    const gate = createGate();
    let headEntered = false;
    const closeRequests: unknown[] = [];
    const h = await createHarness(
      (raw) =>
        new Proxy(raw, {
          get(target, key) {
            if (key === "loadSession") {
              return async (params: acp.LoadSessionRequest) => {
                headEntered = true;
                await gate.ready;
                return target.loadSession(params);
              };
            }
            if (key === "extMethod") {
              return (name: string, params: Record<string, unknown>) => {
                if (name === "session/close") closeRequests.push(params);
                return target.extMethod(name, params);
              };
            }
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
    );
    try {
      const first = await h.call(h.socket, "session/new");
      const sessionId = first.result?.sessionId;
      expect(sessionId).toBeDefined();
      const head = h.send(h.socket, "session/load", { sessionId });
      await until(() => headEntered);
      const disconnected = h.open();
      h.send(disconnected, method, { sessionId: "ses-abandoned" });
      // 协议入口含异步能力检查；下一次事件循环前让请求完成入队。
      await Bun.sleep(0);
      h.disconnect(disconnected);
      const barrier = h.send(h.socket, "session/load", { sessionId });
      gate.release();
      expect((await h.reply(h.socket, head)).error).toBeUndefined();
      expect((await h.reply(h.socket, barrier)).error).toBeUndefined();
      expect(closeRequests).toEqual([]);
      expect(await h.call(h.socket, "session/prompt", { sessionId, content: [] })).toMatchObject({
        result: { stopReason: "end_turn" },
      });
    } finally {
      gate.release();
    }
  });

  // 失败请求必须恢复实际执行前的绑定，不能覆盖队列中刚成功切换到的会话。
  test.each(["session/load", "session/resume"])("%s 失败恢复最近成功会话的隐式 prompt 目标", async (method) => {
    const gate = createGate();
    let headEntered = false;
    const promptTargets: string[] = [];
    const h = await createHarness(
      (raw) =>
        new Proxy(raw, {
          get(target, key) {
            if (key === "loadSession" || key === "resumeSession") {
              return async (params: acp.LoadSessionRequest | acp.ResumeSessionRequest) => {
                if (params.sessionId === "ses-close-1") {
                  headEntered = true;
                  await gate.ready;
                }
                if (params.sessionId === "ses-failed") throw new Error("target failed");
                return key === "loadSession"
                  ? target.loadSession(params as acp.LoadSessionRequest)
                  : target.resumeSession(params);
              };
            }
            if (key === "prompt") {
              return (params: acp.PromptRequest) => {
                promptTargets.push(params.sessionId);
                return target.prompt(params);
              };
            }
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
      ["--legacy"],
    );
    try {
      expect(await h.call(h.socket, "session/new")).toMatchObject({ result: { sessionId: "ses-close-1" } });
      const head = h.send(h.socket, "session/load", { sessionId: "ses-close-1" });
      await until(() => headEntered);
      const succeeded = h.send(h.socket, method, { sessionId: "ses-success" });
      const failed = h.send(h.socket, method, { sessionId: "ses-failed" });
      gate.release();
      expect((await h.reply(h.socket, head)).error).toBeUndefined();
      expect(await h.reply(h.socket, succeeded)).toMatchObject({ result: { sessionId: "ses-success" } });
      expect((await h.reply(h.socket, failed)).error?.message).toContain("target failed");
      expect(await h.call(h.socket, "session/prompt", { content: [] })).toMatchObject({
        result: { stopReason: "end_turn" },
      });
      expect(promptTargets).toEqual(["ses-success"]);
    } finally {
      gate.release();
    }
  });
});
