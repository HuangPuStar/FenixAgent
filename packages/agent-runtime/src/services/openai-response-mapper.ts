import { extractJsonRpc } from "@fenix/chat-channel";
import type { OpenAIChatCompletionResponse } from "../schemas/openai-chat.schema";
import { classifyAgentTurnEvent, iterateWithSignal } from "./agent-turn-events";

/** Raw or wrapped relay event accepted at the protocol boundary. */
export interface RelayEvent {
  type: string;
  payload?: unknown;
}

interface SessionUpdatePayload {
  sessionUpdate?: string;
  toolCallId?: unknown;
  status?: unknown;
  title?: unknown;
  rawInput?: unknown;
  content?: { type?: string; text?: unknown };
  _meta?: { inputTokens?: unknown; outputTokens?: unknown };
}

function sessionUpdate(event: RelayEvent): SessionUpdatePayload | undefined {
  const rpc = extractJsonRpc(event);
  if (rpc?.method !== "session/update") return undefined;
  return (rpc.params as { update?: SessionUpdatePayload })?.update;
}

function publicText(event: RelayEvent): string {
  const update = sessionUpdate(event);
  return update?.sessionUpdate === "agent_message_chunk" && typeof update.content?.text === "string"
    ? update.content.text
    : "";
}
/**
 * Completed tool executions as OpenAI tool_calls. #218: the ACP path streams
 * tool_call updates, but this adapter previously dropped them, making it
 * impossible for callers (or acceptance tests) to verify that a bound MCP tool
 * actually ran. Only terminal tool_call updates are surfaced, mirroring the
 * OpenAI field semantics (one entry per completed call).
 */
function toolCalls(events: RelayEvent[]): OpenAIChatCompletionResponse["choices"][0]["message"]["tool_calls"] {
  const calls: NonNullable<OpenAIChatCompletionResponse["choices"][0]["message"]["tool_calls"]> = [];
  for (const event of events) {
    const update = sessionUpdate(event);
    if (!update || update.status !== "completed") continue;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") continue;
    if (typeof update.toolCallId !== "string" || typeof update.title !== "string") continue;
    calls.push({
      id: update.toolCallId,
      type: "function",
      function: { name: update.title, arguments: JSON.stringify(update.rawInput ?? {}) },
    });
  }
  return calls.length > 0 ? calls : undefined;
}
/** Real token usage reported by the engine's usage_update, when present. */
function tokenUsage(events: RelayEvent[]): OpenAIChatCompletionResponse["usage"] {
  for (const event of events) {
    const update = sessionUpdate(event);
    if (update?.sessionUpdate !== "usage_update") continue;
    const meta = update._meta;
    const input = meta?.inputTokens;
    const output = meta?.outputTokens;
    if (typeof input !== "number" || typeof output !== "number") continue;
    return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
  }
  return undefined;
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
  const tool_calls = toolCalls(events);
  const usage = tokenUsage(events);
  return {
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: agentId,
    choices: [
      { index: 0, message: { role: "assistant", content: content.join(""), tool_calls }, finish_reason: reason },
    ],
    usage,
  };
}
/** Emit native SSE deltas with one identity, assistant role, and confirmed terminal. */
export async function* mapToSSEChunks(
  events: AsyncIterable<RelayEvent>,
  agentId: string,
  signal?: AbortSignal,
  onStopReason?: (reason: string) => void,
): AsyncGenerator<string, void, undefined> {
  const identity = {
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: agentId,
  };
  const chunk = (delta: Record<string, string>, reason: "stop" | "length" | null = null) =>
    `data: ${JSON.stringify({ ...identity, choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
  yield chunk({ role: "assistant" });
  for await (const event of iterateWithSignal(events, signal)) {
    const reason = finishReason(event);
    if (reason) {
      onStopReason?.(reason);
      yield chunk({}, reason);
      yield "data: [DONE]\n\n";
      return;
    }
    const text = publicText(event);
    if (text) yield chunk({ content: text });
  }
  throw new Error("Agent stream ended without confirmed completion");
}
/** Safe native error builder for errors after streaming begins. */
export function buildOpenAIError(status: number, message: string, type: string, code = "INTERNAL_ERROR") {
  return { status, body: { error: { message, type, param: null, code } } };
}
