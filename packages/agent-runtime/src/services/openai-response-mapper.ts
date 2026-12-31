import { extractJsonRpc } from "@fenix/chat-channel";
import type { OpenAIChatCompletionResponse } from "../schemas/openai-chat.schema";
import { classifyAgentTurnEvent, iterateWithSignal } from "./agent-turn-events";

/** Raw or wrapped relay event accepted at the protocol boundary. */
export interface RelayEvent {
  type: string;
  payload?: unknown;
}

function publicText(event: RelayEvent): string {
  const rpc = extractJsonRpc(event);
  if (rpc?.method !== "session/update") return "";
  const update = (rpc.params as { update?: { sessionUpdate?: string; content?: { type?: string; text?: unknown } } })
    ?.update;
  return update?.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string"
    ? update.content.text
    : "";
}
function finishReason(event: RelayEvent): "stop" | "length" | null {
  const terminal = classifyAgentTurnEvent(event);
  if (!terminal) return null;
  if (terminal.outcome !== "succeeded") throw new Error("Agent turn did not complete successfully");
  if (terminal.stopReason === "end_turn" || terminal.stopReason === "refusal") return "stop";
  if (terminal.stopReason === "max_tokens" || terminal.stopReason === "max_turn_requests") return "length";
  throw new Error("Unrecognized Agent completion");
}
/** Map a confirmed completed turn to native OpenAI JSON. */
export function mapToNonStreamingResponse(events: RelayEvent[], agentId: string): OpenAIChatCompletionResponse {
  let reason: "stop" | "length" | null = null;
  const content: string[] = [];
  for (const event of events) {
    content.push(publicText(event));
    const next = finishReason(event);
    if (next) {
      reason = next;
      break;
    }
  }
  if (!reason) throw new Error("Agent stream ended without confirmed completion");
  return {
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: agentId,
    choices: [{ index: 0, message: { role: "assistant", content: content.join("") }, finish_reason: reason }],
  };
}
/**
 * Emit native SSE deltas with one identity, assistant role, and confirmed terminal.
 * SSE comment frames (`: ping`) keep idle connections alive through proxies; SSE-compliant
 * clients must ignore them, so they are protocol-invisible keep-alives (issue #456).
 */
export async function* mapToSSEChunks(
  events: AsyncIterable<RelayEvent>,
  agentId: string,
  signal?: AbortSignal,
  onStopReason?: (reason: string) => void,
  heartbeatIntervalMs = 15_000,
): AsyncGenerator<string, void, undefined> {
  const identity = {
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: agentId,
  };
  const chunk = (delta: Record<string, string>, reason: "stop" | "length" | null = null) =>
    `data: ${JSON.stringify({ ...identity, choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
  // 空闲基准是最后产出的 SSE 帧而非最后消费的内部事件：tool_call/thought 等被过滤的事件
  // 不落到响应流上，若按事件计时，长工具执行期（#456 的网关空闲断连窗口）会漏发心跳。
  let lastFrameAt = Date.now();
  let heartbeatDelay = heartbeatIntervalMs;
  const markEmitted = () => {
    lastFrameAt = Date.now();
    heartbeatDelay = heartbeatIntervalMs;
  };
  yield chunk({ role: "assistant" });
  const iterator = iterateWithSignal(events, signal)[Symbol.asyncIterator]();
  // 跨心跳循环复用同一个 pending next：async generator 的 next 排队消费事件，
  // 心跳获胜后弃置旧 promise 会把下一帧（含终止帧）吞进无人读取的队列。
  // 声明在 try 外：消费方在首个真实帧前 return 时 finally 仍可安全兜底迟到 rejection。
  let pendingNext: Promise<IteratorResult<RelayEvent>> | undefined;
  try {
    while (true) {
      // 间隔下限 1ms：非正值会让 setTimeout(0) 在事件缺席时忙循环刷满下游队列。
      // timer 在回调内自清理：真实帧先到时本 timer 只是到期后的空触发（resolve 已无人
      // 等待的 promise）；不用内层 try/finally 包 await——Bun 对 async generator 的该结构
      // 转译有 bug（race 结果会变成 undefined）。
      const heartbeat = new Promise<"heartbeat">((resolve) => {
        const timer = setTimeout(
          () => {
            clearTimeout(timer);
            resolve("heartbeat");
          },
          Math.max(1, heartbeatDelay),
        );
      });
      pendingNext ??= iterator.next();
      const next = (await Promise.race([pendingNext, heartbeat])) as IteratorResult<RelayEvent> | "heartbeat";
      if (next === "heartbeat") {
        heartbeatDelay = heartbeatIntervalMs - (Date.now() - lastFrameAt);
        if (heartbeatDelay > 0) continue;
        yield ": ping\n\n";
        markEmitted();
        continue;
      }
      pendingNext = undefined;
      if (next.done) break;
      const event = next.value;
      const reason = finishReason(event);
      if (reason) {
        onStopReason?.(reason);
        yield chunk({}, reason);
        yield "data: [DONE]\n\n";
        return;
      }
      const text = publicText(event);
      if (text) {
        yield chunk({ content: text });
        markEmitted();
      } else {
        // 被过滤的事件不产出帧，也不重置空闲窗口。
        heartbeatDelay = Math.max(1, heartbeatIntervalMs - (Date.now() - lastFrameAt));
      }
    }
  } finally {
    // 迟到 rejection 无人消费（消费方已提前 return）时只吞掉这一个 promise，不影响主链路抛错。
    pendingNext?.catch(() => {});
    await iterator.return?.(undefined);
  }
  throw new Error("Agent stream ended without confirmed completion");
}
/** Safe native error builder for errors after streaming begins. */
export function buildOpenAIError(status: number, message: string, type: string, code = "INTERNAL_ERROR") {
  return { status, body: { error: { message, type, param: null, code } } };
}
