import type * as acp from "@agentclientprotocol/sdk";
import { AcpSessionCancellation } from "./acp-session-cancellation.js";
import { type AcpSessionState, cancelPendingPermissions } from "./acp-session-state.js";
import { forwardUserInputQueueRequest } from "./acp-user-input-request.js";
import {
  createSessionOperations,
  type SessionOperations,
  type SessionOperationsFactory,
} from "./session-operations.js";

export { type AcpSessionState, createAcpSessionState } from "./acp-session-state.js";
export { forwardUserInputQueueRequest, type UserInputQueueForwardContext } from "./acp-user-input-request.js";

import { extractModelState, extractModeState } from "./config-options-utils.js";
import {
  ACP_METHOD,
  createErrorResponse,
  createForwardedErrorResponse,
  createSuccessResponse,
  isTransportMessage,
  type JsonRpcRequest,
} from "./json-rpc.js";
import { readPlatformMcpServers } from "./mcp-servers.js";
import type { ContentBlock, PermissionResponsePayload } from "./types.js";

/** 本地与远端 relay 共用的 ACP 请求分发配置。 */
export interface AcpDispatcherOptions {
  createSessionOperations?: SessionOperationsFactory;
  send: (message: unknown) => void;
  workspace?: string;
  /** 处理来自前端的 control_response / permission_response */
  onControlResponse?: (requestId: string, approved: boolean, extra?: Record<string, unknown>) => void;
  /** 将前端权限选择送回 spawnAcpAgent 中等待的 requestPermission。 */
  onPermissionOutcome?: (
    requestId: string,
    outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string },
  ) => boolean;
}

export class AcpDispatcher {
  private workspace: string;
  private readonly cancellations: AcpSessionCancellation;
  private readonly sessionLifecycle: SessionOperations;
  private send: (message: unknown) => void;
  private onControlResponse?: (requestId: string, approved: boolean, extra?: Record<string, unknown>) => void;
  private onPermissionOutcome?: (
    requestId: string,
    outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string },
  ) => boolean;

  constructor(
    private state: AcpSessionState,
    options: AcpDispatcherOptions,
  ) {
    this.send = options.send;
    this.sessionLifecycle = createSessionOperations(() => this.state, options.createSessionOperations);
    this.cancellations = new AcpSessionCancellation(state, options.send, (sessionId) =>
      this.sessionLifecycle.cancelQueued(sessionId),
    );
    this.workspace = options.workspace ?? process.cwd();
    this.onControlResponse = options.onControlResponse;
    this.onPermissionOutcome = options.onPermissionOutcome;
  }

  /** 处理从 WS 收到的原始消息（可能是 JSON-RPC 或传输层消息） */
  async handleMessage(raw: unknown): Promise<void> {
    if (isTransportMessage(raw)) {
      console.log("[acp-dispatcher] ← transport:", JSON.stringify(raw).slice(0, 500));
      await this.handleTransportMessage(raw as Record<string, unknown>);
      return;
    }

    const msg = raw as Record<string, unknown>;
    if ((msg as { jsonrpc?: string }).jsonrpc === "2.0" && msg.method && msg.id !== undefined) {
      // 请求体可能带 `mcpServers[].headers` 里的会话 Bearer，日志只记录方法与 id。
      console.log("[acp-dispatcher] ← rpc:", msg.method, msg.id);
      await this.handleRequest(msg as unknown as JsonRpcRequest);
      return;
    }

    // 处理 JSON-RPC 通知（有 method 但无 id），如 session/update
    if ((msg as { jsonrpc?: string }).jsonrpc === "2.0" && msg.method && msg.id === undefined) {
      console.log("[acp-dispatcher] ← notification:", msg.method);
      if (msg.method === ACP_METHOD.SESSION_CANCEL) {
        await this.cancellations.cancel(undefined, msg.params as { sessionId?: string } | undefined);
      } else {
        this.send({ jsonrpc: "2.0", method: msg.method, params: msg.params });
      }
      return;
    }

    // 处理来自前端的 JSON-RPC 响应（如 permission_response）
    if ((msg as { jsonrpc?: string }).jsonrpc === "2.0" && msg.result && msg.id !== undefined) {
      const respId = msg.id as string;
      if (respId.startsWith("perm_")) {
        const result = msg.result as Record<string, unknown>;
        const rawOutcome = (result?.outcome as Record<string, unknown>) ?? {};
        // selected 仅表示选项被选中，批准或拒绝仍由 optionId 决定。
        const optionId = (rawOutcome.optionId as string) ?? "";
        const selected = rawOutcome.outcome === "selected";
        const approved = selected && (optionId.startsWith("allow_") || optionId === "allow");

        // 1. canUseTool 路径（claude-acp-adapter）
        if (this.onControlResponse) {
          this.onControlResponse(respId, approved, result);
        }

        // 2. requestPermission 路径（opencode/ccb 的 spawnAcpAgent）
        if (this.onPermissionOutcome) {
          const typedOutcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string } = selected
            ? { outcome: "selected", optionId }
            : { outcome: "cancelled" };
          this.onPermissionOutcome(respId, typedOutcome);
        }
      }
      return;
    }
  }

  private async handleTransportMessage(msg: Record<string, unknown>): Promise<void> {
    switch (msg.type) {
      case "connect":
        if (this.state.connection) {
          this.send({
            type: "status",
            payload: {
              connected: true,
              agentInfo: { name: "remote-agent" },
              capabilities: this.state.agentCapabilities,
            },
          });
        }
        break;
      case "disconnect":
        this.handleDisconnect();
        break;
      case "ping":
        this.send({ type: "pong" });
        break;
      case "control_response":
      case "permission_response": {
        const requestId = (msg.request_id as string) ?? "";
        const approved = (msg.approved as boolean) ?? false;
        const extra = (msg.extra ?? msg.payload ?? {}) as Record<string, unknown>;
        if (this.onControlResponse && requestId) {
          this.onControlResponse(requestId, approved, extra);
        }
        break;
      }
      case "cancel_pending_permissions": {
        // relay 全部断开后取消权限等待，避免旧客户端无法再回复。
        cancelPendingPermissions(this.state);
        if (this.onPermissionOutcome) {
          // 哨兵让 spawnAcpAgent 一并解除它持有的权限等待。
          this.onPermissionOutcome("__cancel_all__", { outcome: "cancelled" });
        }
        break;
      }
    }
  }

  private async handleRequest(msg: JsonRpcRequest): Promise<void> {
    const { id, method, params } = msg;
    const _t0 = Date.now();
    try {
      switch (method) {
        case ACP_METHOD.SESSION_NEW:
          await this.handleNewSession(id, (params ?? {}) as Record<string, unknown>);
          break;
        case ACP_METHOD.SESSION_PROMPT:
          await this.handlePrompt(id, params as { content: ContentBlock[]; sessionId?: string });
          break;
        case ACP_METHOD.SESSION_CANCEL:
          await this.cancellations.cancel(id, params as { sessionId?: string } | undefined);
          break;
        case ACP_METHOD.SESSION_SET_MODEL:
          await this.handleSetSessionModel(id, params as { modelId: string });
          break;
        case ACP_METHOD.SESSION_SET_MODE:
          await this.handleSetSessionMode(id, params as { modeId: string });
          break;
        case ACP_METHOD.SESSION_LIST:
          await this.handleListSessions(id, (params ?? {}) as { cwd?: string; cursor?: string });
          break;
        case ACP_METHOD.SESSION_LOAD:
          await this.handleLoadSession(id, params as { sessionId: string; cwd?: string });
          break;
        case ACP_METHOD.SESSION_RESUME:
          await this.handleResumeSession(id, params as { sessionId: string; cwd?: string });
          break;
        case ACP_METHOD.SESSION_DELETE:
          await this.handleDeleteSession(id, params as { sessionId: string });
          break;
        case ACP_METHOD.SESSION_RENAME:
          await this.handleRenameSession(id, params as { sessionId: string; title: string });
          break;
        // Peri steer（用户输入队列）：四个扩展方法原样透传给 agent，不落本地状态
        case ACP_METHOD.SESSION_INPUT_SNAPSHOT:
        case ACP_METHOD.SESSION_INPUT_ENQUEUE:
        case ACP_METHOD.SESSION_INPUT_DISPATCH:
        case ACP_METHOD.SESSION_INPUT_TAKEBACK: {
          const sessionId = (params as { sessionId?: unknown } | undefined)?.sessionId;
          await forwardUserInputQueueRequest({
            connection: this.state.connection,
            send: this.send,
            id,
            method,
            params,
            run:
              typeof sessionId === "string" && sessionId.length > 0
                ? (operation) => this.sessionLifecycle.withSession(sessionId, operation, this.sessionOperationOptions())
                : undefined,
          });
          break;
        }
        default:
          this.send(createErrorResponse(id, -32601, `Method not found: ${method}`));
      }
      console.log("[acp-dispatcher] → rpc response:", JSON.stringify({ method, id, elapsed: Date.now() - _t0 }));
    } catch (error) {
      console.error(
        "[acp-dispatcher] ✗ rpc error:",
        JSON.stringify({ method, id, elapsed: Date.now() - _t0, error: (error as Error).message }),
      );
      this.send(createErrorResponse(id, -32603, (error as Error).message));
    }
  }

  private handleDisconnect(): void {
    this.cancellations.clear();
    cancelPendingPermissions(this.state);
    this.state.connection = null;
    this.state.sessionId = null;
    this.send({ type: "status", payload: { connected: false } });
  }

  private sessionOperationOptions() {
    return {
      cwd: this.workspace,
      onResume: (resumed: acp.ResumeSessionResponse) => {
        this.state.modelState = extractModelState(resumed.configOptions);
        this.state.modeState = resumed.modes ?? extractModeState(resumed.configOptions);
      },
    };
  }

  private async handleNewSession(id: number | string, params: Record<string, unknown>): Promise<void> {
    if (!this.state.connection) {
      this.send(createErrorResponse(id, -32000, "Not connected to agent"));
      return;
    }
    try {
      const mcpServers = readPlatformMcpServers(params.mcpServers);
      const result = await this.sessionLifecycle.run(null, (connection) =>
        connection.newSession({ cwd: this.workspace, mcpServers }),
      );
      this.state.sessionId = result.sessionId;
      this.state.modelState = extractModelState(result.configOptions);
      this.state.modeState = result.modes ?? extractModeState(result.configOptions);
      this.send(
        createSuccessResponse(id, {
          ...result,
          sessionId: result.sessionId,
          promptCapabilities: this.state.promptCapabilities,
          models: this.state.modelState,
          modes: this.state.modeState,
        }),
      );
    } catch (error) {
      this.send(createErrorResponse(id, -32603, `Failed to create session: ${(error as Error).message}`));
    }
  }

  /** 显式会话 ID 防止共享 relay 串会话；旧客户端仍使用连接当前会话。 */
  private async handlePrompt(
    id: number | string,
    params: { content: ContentBlock[]; sessionId?: string },
  ): Promise<void> {
    const sessionId = params.sessionId ?? this.state.sessionId;
    if (!this.state.connection || !sessionId) {
      this.send(createErrorResponse(id, -32000, "No active session"));
      return;
    }
    try {
      const result = await this.sessionLifecycle.prompt(
        sessionId,
        async (connection) => {
          const complete = this.cancellations.beginPrompt(sessionId);
          try {
            return await connection.prompt({ sessionId, prompt: params.content as acp.ContentBlock[] });
          } finally {
            complete();
          }
        },
        this.sessionOperationOptions(),
      );
      this.send(createSuccessResponse(id, result));
    } catch (error) {
      this.send(createForwardedErrorResponse(id, error, `Prompt failed: ${(error as Error).message}`));
    }
  }

  /** 处理 JSON-RPC 响应形式的 permission_response（匹配 agent 发来的 requestPermission 的 id） */
  handlePermissionResponse(id: number | string, payload: PermissionResponsePayload): void {
    const pending = this.state.pendingPermissions.get(payload.requestId);
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.state.pendingPermissions.delete(payload.requestId);
    pending.resolve(payload.outcome);
    this.send(createSuccessResponse(id, { acknowledged: true }));
  }

  private async handleSetSessionModel(id: number | string, params: { modelId: string }): Promise<void> {
    const sessionId = this.state.sessionId;
    if (!this.state.connection || !sessionId) {
      this.send(createErrorResponse(id, -32000, "No active session"));
      return;
    }
    if (!this.state.modelState) {
      this.send(createErrorResponse(id, -32000, "Model selection not supported"));
      return;
    }
    try {
      // 校验 modelId 是否在 availableModels 中
      const availableIds = this.state.modelState.availableModels.map((m) => m.modelId);
      if (!availableIds.includes(params.modelId)) {
        console.warn(
          `[acp-dispatcher] setSessionModel: modelId "${params.modelId}" not in availableModels, ` +
            `rejecting. Available: ${availableIds.join(", ")}`,
        );
        this.send(createErrorResponse(id, -32602, `Model "${params.modelId}" is not available`));
        return;
      }

      await this.sessionLifecycle.withSession(
        sessionId,
        async (connection) =>
          connection.setSessionConfigOption?.({
            sessionId,
            configId: "model",
            value: params.modelId,
          }),
        this.sessionOperationOptions(),
      );
      this.state.modelState = { ...this.state.modelState, currentModelId: params.modelId };
      this.send(createSuccessResponse(id, { modelId: params.modelId }));
    } catch (error) {
      this.send(createErrorResponse(id, -32603, `Failed to set model: ${(error as Error).message}`));
    }
  }

  private async handleSetSessionMode(id: number | string, params: { modeId: string }): Promise<void> {
    const sessionId = this.state.sessionId;
    if (!this.state.connection || !sessionId) {
      this.send(createErrorResponse(id, -32000, "No active session"));
      return;
    }
    if (!this.state.modeState) {
      this.send(createErrorResponse(id, -32000, "Mode selection not supported"));
      return;
    }
    try {
      await this.sessionLifecycle.withSession(
        sessionId,
        (connection) =>
          connection.setSessionMode({
            sessionId,
            modeId: params.modeId,
          }),
        this.sessionOperationOptions(),
      );
      this.state.modeState = { ...this.state.modeState, currentModeId: params.modeId };
      this.send(createSuccessResponse(id, { modeId: params.modeId }));
    } catch (error) {
      this.send(createErrorResponse(id, -32603, `Failed to set mode: ${(error as Error).message}`));
    }
  }

  private async handleListSessions(id: number | string, params: { cwd?: string; cursor?: string }): Promise<void> {
    if (!this.state.connection) {
      this.send(createErrorResponse(id, -32000, "Not connected to agent"));
      return;
    }
    if (!this.state.agentCapabilities?.sessionCapabilities?.list) {
      this.send(createErrorResponse(id, -32000, "Listing sessions is not supported by this agent"));
      return;
    }
    try {
      const result = await this.state.connection.listSessions({
        cwd: this.workspace,
        cursor: params.cursor,
      });
      const MAX_SESSIONS = 20;
      // 过滤掉标题为空或以 "New session" 开头的会话
      const filtered = result.sessions.filter(
        (s: acp.SessionInfo) => s.title?.trim() && !s.title.trim().toLowerCase().startsWith("new session"),
      );
      const sessions = filtered.slice(0, MAX_SESSIONS);
      this.send(
        createSuccessResponse(id, {
          sessions,
          nextCursor: result.nextCursor,
          _meta: result._meta,
        }),
      );
    } catch (error) {
      this.send(createErrorResponse(id, -32603, `Failed to list sessions: ${(error as Error).message}`));
    }
  }

  private async handleLoadSession(
    id: number | string,
    params: { sessionId: string; cwd?: string; mcpServers?: unknown },
  ): Promise<void> {
    if (!this.state.connection) {
      this.send(createErrorResponse(id, -32000, "Not connected to agent"));
      return;
    }
    if (!this.state.agentCapabilities?.loadSession) {
      this.send(createErrorResponse(id, -32000, "Loading sessions is not supported"));
      return;
    }
    try {
      const mcpServers = readPlatformMcpServers(params.mcpServers);
      const result = await this.sessionLifecycle.run(params.sessionId, (connection) =>
        connection.loadSession({
          sessionId: params.sessionId,
          cwd: this.workspace,
          mcpServers,
        }),
      );
      this.state.sessionId = params.sessionId;
      this.state.modelState = extractModelState(result.configOptions);
      this.state.modeState = result.modes ?? extractModeState(result.configOptions);
      this.send(
        createSuccessResponse(id, {
          ...result,
          sessionId: params.sessionId,
          promptCapabilities: this.state.promptCapabilities,
          models: this.state.modelState,
          modes: this.state.modeState,
        }),
      );
    } catch (error) {
      this.send(createErrorResponse(id, -32603, `Failed to load session: ${(error as Error).message}`));
    }
  }

  private async handleResumeSession(id: number | string, params: { sessionId: string; cwd?: string }): Promise<void> {
    if (!this.state.connection) {
      this.send(createErrorResponse(id, -32000, "Not connected to agent"));
      return;
    }
    if (!this.state.agentCapabilities?.sessionCapabilities?.resume) {
      this.send(createErrorResponse(id, -32000, "Resuming sessions is not supported"));
      return;
    }
    try {
      const result = await this.sessionLifecycle.run(params.sessionId, (connection) =>
        connection.resumeSession({ sessionId: params.sessionId, cwd: this.workspace }),
      );
      this.state.sessionId = params.sessionId;
      this.state.modelState = extractModelState(result.configOptions);
      this.state.modeState = result.modes ?? extractModeState(result.configOptions);
      this.send(
        createSuccessResponse(id, {
          ...result,
          sessionId: params.sessionId,
          promptCapabilities: this.state.promptCapabilities,
          models: this.state.modelState,
          modes: this.state.modeState,
        }),
      );
    } catch (error) {
      this.send(createErrorResponse(id, -32603, `Failed to resume session: ${(error as Error).message}`));
    }
  }

  private async handleDeleteSession(id: number | string, params: { sessionId: string }): Promise<void> {
    if (!this.state.connection) {
      this.send(createErrorResponse(id, -32000, "Not connected to agent"));
      return;
    }
    try {
      await this.state.connection.deleteSession({ sessionId: params.sessionId });
      this.sessionLifecycle.forget(params.sessionId);
      this.send(createSuccessResponse(id, { deleted: true, sessionId: params.sessionId }));
    } catch (error) {
      this.send(createErrorResponse(id, -32603, `Failed to delete session: ${(error as Error).message}`));
    }
  }

  private async handleRenameSession(id: number | string, _params: { sessionId: string; title: string }): Promise<void> {
    if (!this.state.connection) {
      this.send(createErrorResponse(id, -32000, "Not connected to agent"));
      return;
    }
    this.send(createErrorResponse(id, -32601, "session/rename is not supported by ACP"));
  }
}
