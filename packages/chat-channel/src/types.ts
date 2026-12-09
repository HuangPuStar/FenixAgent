// packages/chat-channel/src/types.ts

import type * as Y from "yjs";
import type { ChatEntryStatus, QuestionProjection, SessionDocStatus, TurnStatus } from "./schema";

// ── Session 级别状态 ──

/**
 * 前端展示状态（由后端聚合层在 setActiveTurn 投影到 Session Doc 的 session.presenting
 * 平铺键，前端只读该投影字段，不再自行从 activeTurnStatus 派生，见
 * web/src/hooks/use-session-state.ts）。旧扁平 10 态枚举（thinking/tool-calling/ready/plan
 * 等）已随 Turn 状态机删除，此类型只保留映射表实际产出的展示值。
 */
export type SessionStatus = "idle" | "loading" | "responding" | "replaying" | "waiting-user" | "done" | "error";

export interface LoadingState {
  kind: "session/bootstrap" | "session/respond" | "tool/executing" | "permission/pending";
  label?: string;
  since: number;
}

// ── Chat 级别状态 ──

export interface SessionSummary {
  sessionId: string;
  title: string;
  preview: string;
  status: "idle" | "active" | "done";
  lastMsgTs: number;
  cwd?: string;
  updatedAt?: string;
}

export interface PermissionRequest {
  id: string;
  tool: string;
  args: unknown;
  level: "ask";
  status: "pending" | "approved" | "denied";
  ts: number;
  /** 可用选项（统一面板透传给 PermissionPanel；行内按钮路径见 use-session-state 的 permissionOptions 合并） */
  options: PermissionOption[];
}

// ── Doc 包装类型 ──

/**
 * 初始快照水合结果：
 * - `loaded`：已应用持久化快照；
 * - `empty`：确认没有快照（或内存 Doc，本就没有持久层）；
 * - `failed` / `stale`：快照未成功应用，此时的空视图**不能**被当作“确实没有历史”。
 *
 * 加载路径在 `failed` / `stale` 时明确拒绝打开（见 `state/factory.ts`），避免把半初始化
 * 的 Doc 留在 DocManager 里被历史源反复读成空。
 */
export type SnapshotHydrationStatus = "loaded" | "empty" | "failed" | "stale";

export interface SnapshotHydration {
  readonly status: SnapshotHydrationStatus;
  /** 仅用于诊断，不进入面向用户的响应。 */
  readonly error?: unknown;
}

export interface ChatDoc {
  ydoc: Y.Doc;
  generation: string;
  provider: RedisProvider;
  /** 打开完成时已落定的快照水合结果；内存 Doc 恒为 `empty`。 */
  readonly hydration: SnapshotHydration;
  destroy(): Promise<void>;
}

export interface SessionDoc {
  ydoc: Y.Doc;
  generation: string;
  provider: RedisProvider;
  /** 打开完成时已落定的快照水合结果；内存 Doc 恒为 `empty`。 */
  readonly hydration: SnapshotHydration;
  destroy(): Promise<void>;
}

/** 同一 ACP 会话投影的 Chat/Session 原子世代。 */
export interface ProjectionDocs {
  rcsSessionId: string;
  generation: string;
  targetAcpSessionId: string | null;
  chat: ChatDoc;
  session: SessionDoc;
}

// ── Redis Provider 接口 ──

export interface RedisProvider {
  destroy(): Promise<void>;
  /**
   * 初次快照水合落定的信号；**永不 reject**，失败以 `status: "failed"` 表达。
   * 打开 Doc 的调用方必须等待它，再初始化结构或读取历史，否则空视图会被误判为无历史。
   */
  readonly hydration: Promise<SnapshotHydration>;
}

// ── Agent Capabilities / Model / Mode 类型（acp-server 本地定义，不依赖 @fenix/acp-link）──

export interface CapabilitiesInfo {
  [key: string]: unknown;
  promptCapabilities?: { image?: boolean; embeddedContext?: boolean; [key: string]: unknown };
  sessionCapabilities?: Record<string, unknown>;
  mcpCapabilities?: Record<string, unknown>;
  loadSession?: boolean;
}

export interface ModelState {
  currentModelId: string;
  availableModels: Array<{ modelId: string; name: string }>;
}

export interface ModeState {
  currentModeId: string;
  availableModes: Array<{ id: string; name: string; description?: string | null }>;
}

// ── React Hook 消费类型 ──

export interface ChatStateSnapshot {
  sessions: SessionSummary[];
  activeSessionId: string;
  permissions: PermissionRequest[];
  /** 从 agent status 消息获取的 Agent 能力集 */
  capabilities: CapabilitiesInfo | null;
  /** 当前 Session 的 Model 状态（来自 session/new 或 session/load 响应） */
  modelState: ModelState | null;
  /** 当前 Session 的 Mode 状态 */
  modeState: ModeState | null;
  /** 可用命令列表（available_commands_update 投影到 Session Doc，slash 命令菜单数据源） */
  availableCommands: Array<{ name: string; description: string; input?: { hint: string } }>;
  /**
   * agent 会话列表是否已权威确认（session_list 响应投影过）。
   * false = 列表尚未到达，此时空列表不代表"无会话"（bootstrap 不得据空列表自动创建，
   * 否则有历史会话时制造"假空"会话）；true = 列表已确认，空列表可安全触发自动创建。
   */
  sessionListLoaded: boolean;
  /** ACP usage_update 或 prompt_complete 返回的当前上下文用量 */
  tokenUsage: TokenUsage | null;
}

/** ACP 报告的当前上下文用量与窗口容量 */
export interface TokenUsage {
  /** 最近一次模型请求时的上下文占用。 */
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  /** 当前模型上下文窗口容量（ACP usage_update.size）。 */
  contextWindow?: number;
}

export interface SessionStateSnapshot {
  activeTurnId?: string | null;
  activeTurnStatus?: TurnStatus | null;
  /** 只读等待归属，不携带请求 ID、问题或审批选项。 */
  pendingUserActionTurnIds?: readonly string[];
  hasUnattributedPendingUserAction?: boolean;
  /** 当前快照所属的 ACP Session ID，用于在会话切换时识别和丢弃过期状态 */
  acpSessionId: string;
  /**
   * 会话文档级状态（Session Doc session.status，create/load 成功后投影为 "ready"）。
   * 与 status（turn 展示态）正交：会话就绪判定（输入框可用性）必须依赖此字段，
   * 而非 turn 状态——无活动 turn 时 turnStatus 恒为 null，用它判定会产生
   * "新会话永远无法发消息"的死锁。
   */
  sessionStatus: SessionDocStatus | null;
  /**
   * 展示态（后端投影字段 session.presenting 直接读取，前端零派生）。
   * 回放 turn（turn_replay_*，load/resume 历史回放）投影为 "replaying"：
   * 静态历史回显，不触发 loading 指示与停止按钮。
   */
  status: SessionStatus;
  /**
   * 展示态（后端投影字段 session.loading 直接读取）：accepting/running/cancelling 期间
   * 非空 { kind: "session/respond", since }，回放 turn 与 idle/终态为 null。
   */
  loading: LoadingState | null;
  /**
   * 展示态（后端投影字段 session.canCancel 直接读取）：accepting/running/awaiting_permission
   * 期间为 true（输出中停止按钮保持可用），回放 turn 与 idle/终态为 false。
   */
  canCancel: boolean;
  /**
   * 回放状态（Session Doc session.replayState）：active = 窗口开启；complete = 宿主显式通知
   * 回放结束（含零历史）。旧客户端忽略该字段；缺失时按原有 presenting/兜底逻辑处理。
   */
  replayState?: "active" | "complete" | null;
  /** 当前投影是否为空（连接建立时服务端写入）；仅用于首次加载空会话的确定性判定。 */
  timelineEmpty?: boolean | null;
  // 注：历史派生字段 messages/streaming/tools/artifacts 已删除（SP-B2 死字段）：
  // 前端唯一消费方是 structuredMessages（ChatInterface 时间线渲染），上述四个
  // 字段全仓零消费且每次流式批次都触发全量派生计算（根因 B2）。
  structuredMessages: StructuredMessage[];
  /**
   * AskUserQuestion 待应答问题投影（questionId → 投影）。
   * 后端聚合层写入 Session Doc root.pendingQuestions（120s expiresAt），
   * 前端只读：pending 过滤 + expiresAt 未过（双保险：后端超时定时器 CAS 迁移
   * 与前端本地剔除都按同一 expiresAt，任何一侧失效面板都不会悬挂）。
   */
  pendingQuestions: Map<string, QuestionProjection>;
  /**
   * Agent 运行时错误（后端 agent.publicError 投影而来，如启动失败/崩溃）。
   * 未发生错误时为空；展示层可在会话顶部呈现。
   */
  agentPublicError?: PublicErrorInfo | null;
}

// ── Structured Messages (Yjs timeline types, Phase C) ──

export type AssistantChunk =
  | { type: "thought"; text: string; visibility?: "summary" | "hidden" }
  | { type: "message"; text: string };

export interface ToolCallContentBlock {
  type: "content" | "diff" | "terminal";
  content?: { type: string; text?: string };
  path?: string;
  oldText?: string;
  newText?: string;
  terminalId?: string;
}

export interface ToolCallDisplayData {
  type: string;
  path?: string;
  lineStart?: number;
  lineEnd?: number;
  totalLines?: number;
  text?: string;
  truncated?: boolean;
}

// 权限选项类型统一为 acp-link 协议定义（kind/label/hint），
// 避免与 Chat 域 schema 权限投影（"allow_once"|"allow_session"|"deny"）混淆。
import type { PermissionOption } from "acp-link/client";

export type { PermissionOption };

/** 展示层公开错误与 Chat Doc 使用同一 DTO；ViewModel 只透明复制字段。 */
export type PublicErrorInfo = import("./public-error").PublicError;

/**
 * 旧 Chat Doc 初始同步未完成时服务端发往客户端的控制消息载荷。
 *
 * 超限帧仍不会写 socket（保护进程与共用连接），但必须让客户端知道哪些文档没有恢复，
 * 而不是把空历史当作“没有历史”。`docs` 是未送达的 docName。
 */
export interface YjsHistoryIncomplete {
  readonly docs: readonly string[];
  readonly reason: "too_large" | "backpressure" | "encode_failed";
  readonly bytes: number;
  readonly limitBytes: number;
  readonly generation?: string;
}

export interface ToolCallMessage {
  turnId?: string | null;
  type: "tool_call";
  id: string;
  title: string;
  status: "running" | "complete" | "error" | "waiting_for_confirmation" | "canceled" | "rejected";
  content: ToolCallContentBlock[];
  rawInput?: Record<string, unknown>;
  rawOutput?: Record<string, unknown>;
  display?: ToolCallDisplayData;
  permissionRequest?: { requestId: string; options: PermissionOption[] };
  isStandalonePermission?: boolean;
  subMessages?: StructuredMessage[];
  /** 工具执行失败的脱敏错误（后端 ToolCallProjection.publicError 投影而来） */
  publicError?: PublicErrorInfo;
}

export interface AssistantMessage {
  turnId?: string | null;
  entryStatus?: ChatEntryStatus;
  sourceEntryId?: string;
  type: "assistant_message";
  id: string;
  chunks: AssistantChunk[];
  seq: number;
  ts: number;
  /** 本 turn 失败的脱敏错误（后端 ChatEntry.error 投影而来，挂在最后一段助手消息） */
  error?: PublicErrorInfo;
  /**
   * 新同步投影的分段来源入口 id（仅展示层使用）。
   *
   * 旧投影/手工消息可缺省；新投影按有序工具边界切段时必须提供，避免入口 id 自身含 `#`
   * 时无法区分“base 为 e#1 的段 0”和“base 为 e 的段 1”。
   */
  entryBaseId?: string;
  /** 正文段序号（从 0 开始），与工具 occurrence ordinal 不同。 */
  entryBoundaryOrdinal?: number;
  /** 本段之前最后一个 marker 在 entry 内的 occurrence 序号（包含 run 内连续工具）。 */
  entryBoundaryMarkerOrdinal?: number | null;
  /** 本段之前的最后一个工具 id；无前置工具为 null，工具 run 取尾工具，正文段 0 也可非空。 */
  entryBoundaryToolId?: string | null;
  /** 本 entry 已见到的去重后边界数量。 */
  entryBoundaryCount?: number;
  /** 边界序号出现缺口/重复，说明标记不完整；合并器必须显式降级。 */
  entryBoundaryIssue?: boolean;
}

export interface UserMessage {
  turnId?: string | null;
  entryStatus?: ChatEntryStatus;
  sourceEntryId?: string;
  type: "user_message";
  id: string;
  content: string;
  seq: number;
  ts: number;
}

export type PlanEntryPriority = "high" | "medium" | "low";
export type PlanEntryStatus = "pending" | "in_progress" | "completed";

export interface PlanEntryData {
  content: string;
  priority: PlanEntryPriority;
  status: PlanEntryStatus;
}

export interface PlanMessage {
  type: "plan";
  id: string;
  /** 计划所属 turn；同一 turn 的计划更新在展示层只保留最新快照。 */
  turnId?: string | null;
  entries: PlanEntryData[];
}

export type StructuredMessage = AssistantMessage | UserMessage | ToolCallMessage | PlanMessage;
