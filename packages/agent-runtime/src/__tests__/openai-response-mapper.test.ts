import { describe, expect, test } from "bun:test";
import { buildOpenAIError, mapToNonStreamingResponse, mapToSSEChunks } from "../services/openai-response-mapper";

describe("mapToNonStreamingResponse", () => {
  // 内部推理事件不得暴露到 SDK 响应。
  test("将 agent_thought_chunk 不暴露到响应", () => {
    const events = [
      {
        type: "session_data",
        payload: {
          jsonrpc: "2.0",
          method: "session/update",
          params: { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "让我想想..." } } },
        },
      },
      { type: "session_data", payload: { jsonrpc: "2.0", result: { stopReason: "end_turn" } } },
    ] as any;
    const res = mapToNonStreamingResponse(events, "agent-123");
    expect(res.choices[0].message).not.toHaveProperty("reasoning_content");
    expect(res.choices[0].finish_reason).toBe("stop");
  });

  // agent_message_chunk → content
  test("将 agent_message_chunk 映射到 content", () => {
    const events = [
      {
        type: "session_data",
        payload: {
          jsonrpc: "2.0",
          method: "session/update",
          params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "您好！" } } },
        },
      },
      { type: "session_data", payload: { jsonrpc: "2.0", result: { stopReason: "end_turn" } } },
    ] as any;
    const res = mapToNonStreamingResponse(events, "agent-123");
    expect(res.choices[0].message.content).toBe("您好！");
  });

  // 工具执行事件不得伪造为模型正文。
  test("将 tool_call 不暴露内部工具 XML", () => {
    const events = [
      {
        type: "session_data",
        payload: {
          jsonrpc: "2.0",
          method: "session/update",
          params: { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "get_weather" } },
        },
      },
      {
        type: "session_data",
        payload: {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            update: { sessionUpdate: "tool_call_update", toolCallId: "t1", title: "get_weather", status: "completed" },
          },
        },
      },
      {
        type: "session_data",
        payload: {
          jsonrpc: "2.0",
          method: "session/update",
          params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "今天晴天" } } },
        },
      },
      { type: "session_data", payload: { jsonrpc: "2.0", result: { stopReason: "end_turn" } } },
    ] as any;
    const res = mapToNonStreamingResponse(events, "agent-123");
    expect(res.choices[0].message.content).not.toContain("tool_call");
    expect(res.choices[0].message.content).not.toContain("tool_result");
    expect(res.choices[0].message.content).toContain("今天晴天");
  });

  // 无 agent_thought_chunk 时 reasoning_content 不出现
  test("无 thinking 时 reasoning_content 不出现在响应中", () => {
    const events = [
      {
        type: "session_data",
        payload: {
          jsonrpc: "2.0",
          method: "session/update",
          params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "直接回答" } } },
        },
      },
      { type: "session_data", payload: { jsonrpc: "2.0", result: { stopReason: "end_turn" } } },
    ] as any;
    const res = mapToNonStreamingResponse(events, "agent-123");
    expect(res.choices[0].message).not.toHaveProperty("reasoning_content");
  });

  // 内部计划不得暴露到 SDK 响应。
  test("将 plan 事件不暴露到响应", () => {
    const events = [
      {
        type: "session_data",
        payload: {
          jsonrpc: "2.0",
          method: "session/update",
          params: { update: { sessionUpdate: "plan", entries: [{ content: "Step 1", status: "pending" }] } },
        },
      },
      {
        type: "session_data",
        payload: {
          jsonrpc: "2.0",
          method: "session/update",
          params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } } },
        },
      },
      { type: "session_data", payload: { jsonrpc: "2.0", result: { stopReason: "end_turn" } } },
    ] as any;
    const res = mapToNonStreamingResponse(events, "agent-123");
    expect(res.choices[0].message).not.toHaveProperty("reasoning_content");
  });
});

describe("mapToSSEChunks heartbeat", () => {
  const chunkEvent = (text: string) =>
    ({
      type: "session_data",
      payload: {
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
      },
    }) as any;
  const doneEvent = { type: "session_data", payload: { jsonrpc: "2.0", result: { stopReason: "end_turn" } } } as any;

  // 空闲期用 SSE 注释帧保活：合规客户端必须忽略，不破坏 OpenAI 协议兼容。
  test("空闲超过心跳间隔时产出 : ping 注释帧", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const events = (async function* () {
      yield chunkEvent("hello");
      await gate;
      yield doneEvent;
    })();
    const frames: string[] = [];
    const consume = (async () => {
      for await (const frame of mapToSSEChunks(events, "agent-123", undefined, undefined, 5)) frames.push(frame);
    })();
    try {
      // 按观察到的帧数条件等待而非固定睡眠，慢机不会提前放行导致帧数不足。
      const deadline = Date.now() + 5000;
      while (frames.filter((frame) => frame === ": ping\n\n").length < 2 && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 2));
      expect(frames.filter((frame) => frame === ": ping\n\n").length).toBeGreaterThanOrEqual(2);
    } finally {
      release();
    }
    await consume;
    expect(frames.at(-2)).toContain('"finish_reason":"stop"');
    expect(frames.at(-1)).toBe("data: [DONE]\n\n");
  });

  // 帧之间无空闲时不应插入多余心跳。
  test("事件连续到达时不插入心跳帧", async () => {
    const events = (async function* () {
      yield chunkEvent("a");
      yield chunkEvent("b");
      yield doneEvent;
    })();
    const frames: string[] = [];
    for await (const frame of mapToSSEChunks(events, "agent-123", undefined, undefined, 60_000)) frames.push(frame);
    expect(frames.filter((frame) => frame === ": ping\n\n").length).toBe(0);
    expect(frames.at(-1)).toBe("data: [DONE]\n\n");
  });

  // 被过滤的事件（thought/tool）不落到响应流上，不能重置空闲窗口：长工具执行期仍按最后
  // 产出帧起算发心跳，否则会重现 #456 的网关空闲断连。
  test("仅有被过滤事件流动时仍按最后产出帧计时发心跳", async () => {
    const thoughtEvent = {
      type: "session_data",
      payload: {
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } } },
      },
    } as any;
    const events = (async function* () {
      yield chunkEvent("visible");
      for (let i = 0; i < 40; i++) {
        yield thoughtEvent;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      yield doneEvent;
    })();
    const frames: string[] = [];
    for await (const frame of mapToSSEChunks(events, "agent-123", undefined, undefined, 20)) frames.push(frame);
    expect(frames.filter((frame) => frame === ": ping\n\n").length).toBeGreaterThanOrEqual(1);
    expect(frames.at(-1)).toBe("data: [DONE]\n\n");
  });
});

describe("buildOpenAIError", () => {
  // 401 错误
  test("构建 401 认证错误", () => {
    const res = buildOpenAIError(401, "Invalid API key", "authentication_error");
    expect(res.status).toBe(401);
    expect(res.body.error.type).toBe("authentication_error");
  });

  // 404 错误
  test("构建 404 未找到错误", () => {
    const res = buildOpenAIError(404, "Agent not found", "invalid_request_error");
    expect(res.status).toBe(404);
  });

  // 500 错误
  test("构建 500 服务器错误", () => {
    const res = buildOpenAIError(500, "Internal error", "server_error");
    expect(res.status).toBe(500);
  });
});
