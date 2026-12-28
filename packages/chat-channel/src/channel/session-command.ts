import { translateSimpleAction } from "../protocol/translator";
import { type NormalizedEvent, TURN_TERMINAL_STATUSES } from "../schema";
import { readActiveTurn } from "../state/chat-writer";
import { agentRuntimeError } from "./relay-errors";
import type { SessionChannelDependencies, SessionConnection } from "./session-connection";
import { type Command, CommandExecutionError, type CommandOutcome } from "./types";

/** 浏览器字段只用于动作前置条件；频道身份始终由已认证连接注入。 */
export function normalizeSessionCommand(connection: SessionConnection, rawAction: Record<string, unknown>): Command {
  const { action, commandId, expectedProjectionVersion, protocolVersion, client, ...payload } = rawAction;
  void protocolVersion;
  void client;
  return {
    rcsSessionId: connection.rcsSessionId,
    commandId: typeof commandId === "string" ? commandId : "",
    type: typeof action === "string" ? action : "",
    sessionId: typeof payload.sessionId === "string" ? payload.sessionId : "",
    payload,
    ...(typeof expectedProjectionVersion === "number" ? { expectedProjectionVersion } : {}),
  };
}

/** 从 ACP content blocks 提取纯文本（供用户消息投影） */
function extractPromptText(content: unknown): string {
  if (!Array.isArray(content)) return "";

  return content
    .filter((block): block is Record<string, unknown> => typeof block === "object" && block !== null)
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

/** 在首次异步写入前登记 RPC，避免最后一个页面断开时中止已有副作用的发送。 */
export async function sendPrompt(
  dependencies: SessionChannelDependencies,
  connection: SessionConnection,
  content: unknown,
  assertCurrent: () => void,
): Promise<CommandOutcome> {
  const { rcsSessionId, userId, agentId, acpSessionId, workspacePath } = connection;
  const { docManager } = dependencies;
  const rpcId = connection.getNextRpcId();
  const rpc = translateSimpleAction({ action: "send_prompt", content, sessionId: acpSessionId }, workspacePath, rpcId);
  const pending = connection.registerPendingPrompt?.(rpcId);
  let turnId: string | undefined;
  try {
    const text = extractPromptText(content);
    if (text) {
      await docManager.openSession(userId, agentId, rcsSessionId);
      assertCurrent();
      turnId = await docManager.registerUserMessage(rcsSessionId, text);
      assertCurrent();
      pending?.bindTurn(turnId);
      dependencies.publishUserMessage?.(rcsSessionId, turnId, text);
    }
    assertCurrent();
    await connection.sendToRelay(rpc);
    assertCurrent();
    return { turnId };
  } catch (error) {
    pending?.cancel();
    const interrupted = error instanceof CommandExecutionError && error.publicErrorType === "ACTION.SESSION_NOT_FOUND";
    if (!interrupted) dependencies.reportError("[SessionChannel] prompt dispatch failed", error);
    // 运行失效可能早于写入完成，只有仍归本次请求的未结束轮次需要补终态。
    const session = turnId && docManager.getSessionYdoc(rcsSessionId);
    const active = session ? readActiveTurn(session) : undefined;
    if (turnId && active?.turnId === turnId && active.turnStatus && !TURN_TERMINAL_STATUSES.has(active.turnStatus)) {
      const event: NormalizedEvent = interrupted
        ? { type: "turn_interrupted", turnId, update: {}, content: null }
        : {
            type: "turn_failed",
            turnId,
            update: {
              publicError: agentRuntimeError(
                "AGENT_RUNTIME.REQUEST_FAILED",
                "relay.prompt_send",
                dependencies.reportLog,
              ),
            },
            content: null,
          };
      docManager.processNormalizedEvent(rcsSessionId, event);
      dependencies.onNormalizedEvent?.(rcsSessionId, event);
    }
    if (error instanceof CommandExecutionError) throw error;
    throw new CommandExecutionError("ACTION.AGENT_UNAVAILABLE");
  }
}
