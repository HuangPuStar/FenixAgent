import { afterEach, expect, test } from "bun:test";
import { extractJsonRpc } from "@fenix/chat-channel";
import Elysia from "elysia";
import { createOpenaiChatRoutes, setOpenAIChatRouteDeps } from "../routes/api/openai-chat";
import { createAgentSession, startPromptTurn } from "../services/agent-prompt-turn";
import { releaseAgentSessionTurns } from "../services/agent-session-admission";
import { apiChatSessions } from "../services/api-chat-session-registry";
import { errorPluginStub } from "./error-plugin-stub";
import { createInMemoryAgentRelay, deferred } from "./fixtures/in-memory-agent-relay";
import { createStubAgentRuntimeAuthGuardPlugin, resetTestAuth, setTestAuth } from "./guard-stubs";

const agent = "123e4567-e89b-12d3-a456-426614174000";
afterEach(() => {
  setOpenAIChatRouteDeps(null);
  resetTestAuth();
  for (const id of ["inst_a", "inst_b"]) {
    apiChatSessions.invalidateInstance(id);
    releaseAgentSessionTurns(id);
  }
});

// 屏障保证四个 turn 已同时进入 prompt，再交错广播回复；不能靠顺序 stub 证明并发。
test("two instances with two sessions each route interleaved JSON/SSE and continuation correctly", async () => {
  setTestAuth({ organizationId: "org", userId: "user" });
  type Pending = { instanceId: string; sessionId: string; id: unknown; label: string };
  const pending: Pending[] = [];
  let gate = deferred<void>();
  let expected = 4;
  const relays = new Map<string, Awaited<ReturnType<typeof createInMemoryAgentRelay>>>();
  for (const instanceId of ["inst_a", "inst_b"]) {
    let sequence = 0;
    const relay = await createInMemoryAgentRelay((message) => {
      const rpc = extractJsonRpc(message);
      if (!rpc) return;
      if (rpc.method === "session/new" || rpc.method === "session/load") {
        const sessionId = (rpc.params as { sessionId?: string })?.sessionId ?? `${instanceId}_session_${++sequence}`;
        relays.get(instanceId)!.emit({ jsonrpc: "2.0", id: rpc.id, result: { sessionId } });
      }
      if (rpc.method === "session/prompt") {
        const params = rpc.params as { sessionId: string; content: Array<{ text: string }> };
        pending.push({ instanceId, sessionId: params.sessionId, id: rpc.id, label: params.content[0].text });
        if (pending.length === expected) gate.resolve();
      }
    });
    relays.set(instanceId, relay);
  }
  setOpenAIChatRouteDeps({
    openAgentSession: async (input) => {
      const instanceId = input.instanceId!;
      input.onResolved?.({
        organizationId: "org",
        userId: "user",
        agentConfigId: agent,
        environmentId: "env",
        instanceId,
        runtimeGeneration: 1,
      });
      const session = createAgentSession({ relayHandle: await relays.get(instanceId)!.connect(), instanceId });
      return {
        instanceId,
        turn: (await startPromptTurn({ session, sessionId: input.sessionId, signal: input.signal })).turn,
      };
    },
  });
  const app = createOpenaiChatRoutes({ authGuardPlugin: createStubAgentRuntimeAuthGuardPlugin() });
  const send = (instanceId: string, label: string, stream: boolean, handle?: string) =>
    app.handle(
      new Request("http://localhost/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-instance-id": instanceId,
          ...(handle ? { "x-session-id": handle } : {}),
        },
        body: JSON.stringify({ model: agent, messages: [{ role: "user", content: label }], stream }),
      }),
    );
  const finish = () => {
    for (const suffix of ["-first", "-last"]) {
      for (const call of [...pending].reverse())
        relays.get(call.instanceId)!.emit({
          type: "message",
          payload: {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: call.sessionId,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: call.label + suffix } },
            },
          },
        });
    }
    for (const call of pending)
      relays.get(call.instanceId)!.emit({ jsonrpc: "2.0", id: call.id, result: { stopReason: "end_turn" } });
  };
  const requests = [
    send("inst_a", "a1", false),
    send("inst_a", "a2", true),
    send("inst_b", "b1", true),
    send("inst_b", "b2", false),
  ];
  await gate.promise;
  expect(new Set(pending.map((p) => p.sessionId)).size).toBe(4);
  finish();
  const responses = await Promise.all(requests);
  for (const [index, response] of responses.entries()) {
    expect(response.status).toBe(200);
    expect(response.headers.get("x-session-id")).toStartWith("fcs_");
    const text = await response.text();
    const label = ["a1", "a2", "b1", "b2"][index];
    expect(text).toContain(label + "-first");
    expect(text).toContain(label + "-last");
    // 随机 completion ID 可能包含短标签前缀，只检查实际发送的完整输出片段。
    for (const other of ["a1", "a2", "b1", "b2"].filter((s) => s !== label)) {
      expect(text).not.toContain(`${other}-first`);
      expect(text).not.toContain(`${other}-last`);
    }
  }
  pending.length = 0;
  expected = 2;
  gate = deferred<void>();
  const next = [
    send("inst_a", "continued-a1", false, responses[0].headers.get("x-session-id")!),
    send("inst_a", "continued-a2", false, responses[1].headers.get("x-session-id")!),
  ];
  await gate.promise;
  finish();
  for (const response of await Promise.all(next)) expect(response.status).toBe(200);
  for (const relay of relays.values()) await relay.physical.close();
});

for (const failure of ["cancel", "rpc-error", "stop", "timeout"] as const) {
  // 四路在同一屏障执行，单会话失败或实例停止不能取消另一实例，收口后监听器与会话锁恢复。
  test(`concurrent ${failure} isolates sessions and releases relay consumers`, async () => {
    setTestAuth({ organizationId: "org", userId: "user" });
    const pending: Array<{ instanceId: string; sessionId: string; id: unknown }> = [];
    const gate = deferred<void>();
    const relays = new Map<string, Awaited<ReturnType<typeof createInMemoryAgentRelay>>>();
    const abort = new AbortController();
    const handles: string[] = [];
    for (const instanceId of ["inst_a", "inst_b"]) {
      let sequence = 0;
      relays.set(
        instanceId,
        await createInMemoryAgentRelay((message) => {
          const rpc = extractJsonRpc(message);
          if (!rpc) return;
          const relay = relays.get(instanceId)!;
          if (rpc.method === "session/new" || rpc.method === "session/load") {
            const sessionId = (rpc.params as { sessionId?: string })?.sessionId ?? `${instanceId}_${++sequence}`;
            relay.emit({ jsonrpc: "2.0", id: rpc.id, result: { sessionId } });
          }
          if (rpc.method === "session/prompt") {
            pending.push({ instanceId, sessionId: (rpc.params as { sessionId: string }).sessionId, id: rpc.id });
            if (pending.length === 4) gate.resolve();
          }
          if (rpc.method === "session/cancel") {
            const call = pending.find((entry) => entry.sessionId === (rpc.params as { sessionId: string }).sessionId);
            if (call) relay.emit({ jsonrpc: "2.0", id: call.id, result: { stopReason: "cancelled" } });
          }
        }),
      );
    }
    setOpenAIChatRouteDeps({
      openAgentSession: async (input) => {
        const instanceId = input.instanceId!;
        const lifecycle = input.onResolved?.({
          organizationId: "org",
          userId: "user",
          agentConfigId: agent,
          environmentId: "env",
          instanceId,
          runtimeGeneration: 1,
        });
        const session = createAgentSession({ relayHandle: await relays.get(instanceId)!.connect(), instanceId });
        const signal = AbortSignal.any([...(input.signal ? [input.signal] : []), ...(lifecycle ? [lifecycle] : [])]);
        const { turn } = await startPromptTurn({ session, sessionId: input.sessionId, signal });
        return { instanceId, turn };
      },
    });
    const app = createOpenaiChatRoutes({ authGuardPlugin: createStubAgentRuntimeAuthGuardPlugin() });
    const requests = ["inst_a", "inst_a", "inst_b", "inst_b"].map((instanceId, index) =>
      app.handle(
        new Request("http://localhost/api/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json", "x-instance-id": instanceId },
          signal: index === 0 ? abort.signal : undefined,
          body: JSON.stringify({
            model: agent,
            messages: [{ role: "user", content: `request-${index}` }],
            stream: true,
          }),
        }),
      ),
    );
    await gate.promise;
    const responses = await Promise.all(requests);
    const bodies = responses.map((response) => {
      handles.push(response.headers.get("x-session-id")!);
      return response.text();
    });
    const first = pending[0];
    if (failure === "stop") apiChatSessions.invalidateInstance("inst_a");
    else if (failure === "rpc-error")
      relays.get("inst_a")!.emit({ jsonrpc: "2.0", id: first.id, error: { code: -32000, message: "failure" } });
    else abort.abort(new DOMException("request ended", failure === "timeout" ? "TimeoutError" : "AbortError"));
    for (const [index, call] of pending.entries()) {
      if (index === 0 || (failure === "stop" && call.instanceId === "inst_a")) continue;
      const relay = relays.get(call.instanceId)!;
      relay.emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: call.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `survivor-${index}` } },
        },
      });
      relay.emit({ jsonrpc: "2.0", id: call.id, result: { stopReason: "end_turn" } });
    }
    const results = await Promise.all(bodies);
    expect(results[2]).toContain("survivor-2");
    expect(results[3]).toContain("survivor-3");
    expect(results[0]).not.toContain("survivor-");
    // prompt 发出后的取消/错误/超时保留句柄供续聊；显式 stop（invalidateInstance）仍立即失效。
    if (failure === "stop") {
      expect(() =>
        apiChatSessions.acquire(handles[0], { organizationId: "org", userId: "user", agentConfigId: agent }),
      ).toThrow("Session unavailable");
    } else {
      const lease = apiChatSessions.acquire(handles[0], {
        organizationId: "org",
        userId: "user",
        agentConfigId: agent,
      });
      apiChatSessions.release(lease, "completed");
    }
    for (const handle of handles.slice(2)) {
      const lease = apiChatSessions.acquire(handle, { organizationId: "org", userId: "user", agentConfigId: agent });
      apiChatSessions.release(lease, "completed");
    }
    for (const relay of relays.values()) {
      expect(relay.listeners.size).toBe(0);
      expect(relay.physical.state).toBe("open");
      await relay.physical.close();
    }
  });
}

// 本 issue 核心场景的 route 级验证：实例被回收重建后 generation 变化，validate 放行并同步，
// 续聊在新 runtime 上经 session/load ack 接回存档会话并完成新 turn。
test("continuation across instance rebuild tolerates generation change", async () => {
  setTestAuth({ organizationId: "org", userId: "user" });
  const prompts: string[] = [];
  let generation = 0;
  let sequence = 0;
  const relay = await createInMemoryAgentRelay((message) => {
    const rpc = extractJsonRpc(message);
    if (!rpc) return;
    if (rpc.method === "session/new" || rpc.method === "session/load") {
      const requested = (rpc.params as { sessionId?: string }).sessionId;
      relay.emit({ jsonrpc: "2.0", id: rpc.id, result: { sessionId: requested ?? `ses_${++sequence}` } });
    }
    if (rpc.method === "session/prompt") {
      prompts.push((rpc.params as { content: Array<{ text: string }> }).content[0].text);
      relay.emit({ jsonrpc: "2.0", id: rpc.id, result: { stopReason: "end_turn" } });
    }
  });
  setOpenAIChatRouteDeps({
    openAgentSession: async (input) => {
      input.onResolved?.({
        organizationId: "org",
        userId: "user",
        agentConfigId: agent,
        environmentId: "env",
        // 模拟实例回收重建：同一逻辑实例，每次调用代次递增。
        instanceId: "inst_a",
        runtimeGeneration: ++generation,
      });
      const session = createAgentSession({ relayHandle: await relay.connect(), instanceId: "inst_a" });
      return { instanceId: "inst_a", turn: (await startPromptTurn({ session, sessionId: input.sessionId })).turn };
    },
  });
  const app = createOpenaiChatRoutes({ authGuardPlugin: createStubAgentRuntimeAuthGuardPlugin() });
  const send = (handle?: string) =>
    app.handle(
      new Request("http://localhost/api/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", ...(handle ? { "x-session-id": handle } : {}) },
        body: JSON.stringify({
          model: agent,
          messages: [{ role: "user", content: handle ? "continue" : "start" }],
        }),
      }),
    );
  const first = await send();
  expect(first.status).toBe(200);
  const handle = first.headers.get("x-session-id")!;
  const second = await send(handle);
  expect(second.status).toBe(200);
  expect(prompts).toEqual(["start", "continue"]);
  const lease = apiChatSessions.acquire(handle, { organizationId: "org", userId: "user", agentConfigId: agent });
  apiChatSessions.release(lease, "completed");
  await relay.physical.close();
});

// 安全链验证：实例重建后 agent 无法回放存档（session/load ack 失败）→ 句柄按 failed 删除，
// 下一轮得到明确的 409 而不是静默错接新进程。
test("failed session/load on rebuilt instance removes the handle", async () => {
  setTestAuth({ organizationId: "org", userId: "user" });
  let failLoad = false;
  let sequence = 0;
  const relay = await createInMemoryAgentRelay((message) => {
    const rpc = extractJsonRpc(message);
    if (!rpc) return;
    if (rpc.method === "session/load") {
      if (failLoad) {
        relay.emit({ jsonrpc: "2.0", id: rpc.id, error: { code: -32000, message: "session not found" } });
        return;
      }
      const requested = (rpc.params as { sessionId?: string }).sessionId;
      relay.emit({ jsonrpc: "2.0", id: rpc.id, result: { sessionId: requested ?? `ses_${++sequence}` } });
    }
    if (rpc.method === "session/new")
      relay.emit({ jsonrpc: "2.0", id: rpc.id, result: { sessionId: `ses_${++sequence}` } });
    if (rpc.method === "session/prompt") relay.emit({ jsonrpc: "2.0", id: rpc.id, result: { stopReason: "end_turn" } });
  });
  setOpenAIChatRouteDeps({
    openAgentSession: async (input) => {
      input.onResolved?.({
        organizationId: "org",
        userId: "user",
        agentConfigId: agent,
        environmentId: "env",
        instanceId: "inst_a",
        runtimeGeneration: 1,
      });
      const session = createAgentSession({ relayHandle: await relay.connect(), instanceId: "inst_a" });
      return { instanceId: "inst_a", turn: (await startPromptTurn({ session, sessionId: input.sessionId })).turn };
    },
  });
  const app = createOpenaiChatRoutes({ authGuardPlugin: createStubAgentRuntimeAuthGuardPlugin() });
  const send = (handle?: string) =>
    app.handle(
      new Request("http://localhost/api/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", ...(handle ? { "x-session-id": handle } : {}) },
        body: JSON.stringify({ model: agent, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
  const first = await send();
  expect(first.status).toBe(200);
  const handle = first.headers.get("x-session-id")!;
  failLoad = true;
  const subject = { organizationId: "org", userId: "user", agentConfigId: agent };
  const second = await send(handle);
  expect(second.status).toBeGreaterThanOrEqual(400);
  expect(() => apiChatSessions.acquire(handle, subject)).toThrow("Session unavailable");
  await relay.physical.close();
});

// 握手期（prompt 发出前）断开：即使句柄此前已 confirm 过 sessionId，本次失败仍按 failed 删除，
// 避免保留一个半途 turn 状态不明的句柄。
test("disconnect during continuation handshake removes the handle", async () => {
  setTestAuth({ organizationId: "org", userId: "user" });
  let releaseOpen!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseOpen = resolve;
  });
  let sequence = 0;
  const relay = await createInMemoryAgentRelay((message) => {
    const rpc = extractJsonRpc(message);
    if (!rpc) return;
    if (rpc.method === "session/new" || rpc.method === "session/load") {
      const requested = (rpc.params as { sessionId?: string }).sessionId;
      relay.emit({ jsonrpc: "2.0", id: rpc.id, result: { sessionId: requested ?? `ses_${++sequence}` } });
    }
    if (rpc.method === "session/prompt") relay.emit({ jsonrpc: "2.0", id: rpc.id, result: { stopReason: "end_turn" } });
  });
  let firstOpen = true;
  setOpenAIChatRouteDeps({
    openAgentSession: async (input) => {
      input.onResolved?.({
        organizationId: "org",
        userId: "user",
        agentConfigId: agent,
        environmentId: "env",
        instanceId: "inst_a",
        runtimeGeneration: 1,
      });
      if (firstOpen) {
        firstOpen = false;
      } else {
        // 续聊请求：validate 之后挂起在握手 gate 上，等待测试断开。
        await gate;
      }
      const session = createAgentSession({ relayHandle: await relay.connect(), instanceId: "inst_a" });
      return { instanceId: "inst_a", turn: (await startPromptTurn({ session, sessionId: input.sessionId })).turn };
    },
  });
  const app = createOpenaiChatRoutes({ authGuardPlugin: createStubAgentRuntimeAuthGuardPlugin() });
  const send = (handle?: string, signal?: AbortSignal) =>
    app.handle(
      new Request("http://localhost/api/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", ...(handle ? { "x-session-id": handle } : {}) },
        signal,
        body: JSON.stringify({ model: agent, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
  const first = await send();
  expect(first.status).toBe(200);
  await first.text();
  const handle = first.headers.get("x-session-id")!;
  const abort = new AbortController();
  const second = send(handle, abort.signal);
  await new Promise((resolve) => setTimeout(resolve, 10));
  abort.abort();
  releaseOpen();
  await second;
  const subject = { organizationId: "org", userId: "user", agentConfigId: agent };
  expect(() => apiChatSessions.acquire(handle, subject)).toThrow("Session unavailable");
  await relay.physical.close();
});

// 断线后立即续聊：底层会话准入的第二处 BUSY（上一轮取消终态未收口）不能按 failed 删除
// 已确认句柄——否则「断线后马上重试」这个最常见的时序会永久丢失接回入口。
test("immediate continuation during unsettled cancellation stays busy and keeps the handle", async () => {
  setTestAuth({ organizationId: "org", userId: "user" });
  const prompts: Array<{ id: unknown; sessionId: string }> = [];
  let sequence = 0;
  const relay = await createInMemoryAgentRelay((message) => {
    const rpc = extractJsonRpc(message);
    if (!rpc) return;
    if (rpc.method === "session/new" || rpc.method === "session/load") {
      const requested = (rpc.params as { sessionId?: string }).sessionId;
      relay.emit({ jsonrpc: "2.0", id: rpc.id, result: { sessionId: requested ?? `ses_${++sequence}` } });
    }
    if (rpc.method === "session/prompt") {
      prompts.push({ id: rpc.id, sessionId: (rpc.params as { sessionId: string }).sessionId });
      // 首个 prompt 悬挂等待取消；续聊 prompt 直接完成，供非流式路径收敛。
      if (prompts.length > 1) {
        relay.emit({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { stopReason: "end_turn" },
        });
      }
    }
    // session/cancel 不自动回终态：由测试用原 prompt 的 RPC ID 补发 cancelled。
  });
  setOpenAIChatRouteDeps({
    openAgentSession: async (input) => {
      input.onResolved?.({
        organizationId: "org",
        userId: "user",
        agentConfigId: agent,
        environmentId: "env",
        instanceId: "inst_a",
        runtimeGeneration: 1,
      });
      const session = createAgentSession({ relayHandle: await relay.connect(), instanceId: "inst_a" });
      return { instanceId: "inst_a", turn: (await startPromptTurn({ session, sessionId: input.sessionId })).turn };
    },
  });
  const app = new Elysia()
    .use(errorPluginStub)
    .use(createOpenaiChatRoutes({ authGuardPlugin: createStubAgentRuntimeAuthGuardPlugin() }));
  const send = (handle?: string, stream = false) =>
    app.handle(
      new Request("http://localhost/api/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", ...(handle ? { "x-session-id": handle } : {}) },
        body: JSON.stringify({
          model: agent,
          messages: [{ role: "user", content: handle ? "continue" : "hi" }],
          stream,
        }),
      }),
    );
  // 首轮流式请求：读到首帧即断开，relay 收到 session/cancel 但不回终态。
  const first = await send(undefined, true);
  const handle = first.headers.get("x-session-id")!;
  const reader = first.body!.getReader();
  await reader.read();
  await reader.cancel();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(prompts.length).toBe(1);
  // 立即续聊：准入仍在等待上一轮取消终态，应 BUSY 且句柄保留。
  const second = await send(handle);
  expect(second.status).toBe(409);
  const busy = (await second.json()) as { error?: { code?: string } };
  expect(busy.error?.code).toBe("AGENT_SESSION_BUSY");
  const subject = { organizationId: "org", userId: "user", agentConfigId: agent };
  apiChatSessions.release(apiChatSessions.acquire(handle, subject), "completed");
  // 取消终态收口后，同一句柄续聊成功。
  relay.emit({ jsonrpc: "2.0", id: prompts[0].id, result: { stopReason: "cancelled" } });
  const third = await send(handle);
  expect(third.status).toBe(200);
  expect(prompts.length).toBe(2);
  apiChatSessions.release(apiChatSessions.acquire(handle, subject), "completed");
  await relay.physical.close();
});
