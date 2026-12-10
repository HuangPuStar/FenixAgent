/**
 * ChatInterface — 会话消息区 + 输入岛 + 上下文面板的组合容器。
 *
 * 来源：逐字复制 `packages/chat-channel/web/components/ChatInterface.tsx`（旧路径，已于 2026-09-21 由 8f364c109 删除）（结构、类名、交互与文案不变）。
 * 纯化改动点：
 * - 包内 API 客户端（`envApi` / `agentApi` / `mcpApi` / `unwrap`）与 agent 配置查询逻辑移除，
 *   绑定 MCP 列表改为 `boundMcps` prop 由宿主注入（原查询链见 `ChatInterfaceProps.boundMcps`）。
 * - `ChatStatsDispatcher` + window `chat:stats` 事件改为 `onStatsChange` 回调（节流/幂等交给宿主）。
 * - sonner `toast` 改为 `onNotice` 回调；`localStorage` 会话记忆移出组件（见 `onSessionCreated`）。
 * - `structuredToThreadEntries`（依赖 YJS doc 助手 + i18n 单例的传输/持久化投影层）改为
 *   `projectEntries` 注入。
 * - 提交链路抽到 `./internal/use-chat-input-submit`、调试快照抽到 `./internal/use-debug-snapshot`
 *   （单文件 500 行约束）；类型与工具函数全部改为包内导入，i18n 收敛到 `UI_COMPONENTS_NS`。
 * - 空状态建议提示词与消息「引用」原经 window 事件回到 ChatComposer，纯化后由
 *   `./internal/use-composer-input-bridge` 在包内自闭合（把包内事件汇入宿主注入的
 *   `subscribeExternal` 通道，见该文件说明）。
 * - `loadPeriTaskDetail` 端口与 `PeriTaskDetailSheet` 详情抽屉一并移除（2026-09-18）：`PeriTask*`
 *   三件套源自 `agent-runtime`，在 `apps/web` 无对应实现，属旧组件。`ChatStatusPanel` 的 tasks Tab
 *   仍在（`periTasks` / `periTasksLoaded` 保留）；详情入口改由 `renderPeriTaskDetail` 注入槽承接
 *   （宿主渲染自己的抽屉），未注入时任务行只读。
 * - `ContextPanel` 右栏与其开关一并移除（2026-09-18）：该面板源自 `chat-channel`，`apps/web` 从不渲染它
 *   （宿主走自己的 `apps/web/src/pages/agent-panel/ChatArea.tsx`，CE 阶段 2 任务 1.6 T5b 起由该处接管），
 *   源 ACPMain 也一直传 `hideContextPanel={true}`。
 *   `hideContextPanel` prop 随之删除；`renderEntries` / `promptUsage` 仍被状态面板与输入岛上下文计使用。
 */

import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { UI_COMPONENTS_NS } from "../../i18n/namespace";
import { Button } from "../../ui/button";
import { CHAT_COMPOSER_TOP_CARD_INSET_CLASS, CHAT_COMPOSER_WIDTH_CLASS, ChatComposer } from "../composer/ChatComposer";
import { derivePendingPermissions, deriveTodoItems } from "../lib/chat-derived-state";
import { extractChangedFiles } from "../lib/extract-changed-files";
import { classifyToolSemantic } from "../lib/tool-semantic";
import { type OpenUIActionHandler, OpenUIActionProvider } from "../openui/action-context";
import { composeOpenUIActionMessage, openExternalUrl } from "../openui/action-message";
import { ChatStatusPanel } from "../panels/chat-status-panel";
import { PermissionPanel } from "../panels/PermissionPanel";
import { QuestionPanel } from "../panels/QuestionPanel";
import { UserInputQueuePanel } from "../panels/user-input-queue-panel";
import type { StructuredMessage, ThreadEntry, TokenUsage } from "../types";
import { ChatView } from "../view/ChatView";
import { useChatMessageWindow } from "../view/chat-render-window";
import type { ChatInterfaceHandle, ChatInterfaceProps } from "./chat-interface-types";
import { useChatInputSubmit } from "./internal/use-chat-input-submit";
import { useComposerInputBridge } from "./internal/use-composer-input-bridge";
import { useChatDebugSnapshot } from "./internal/use-debug-snapshot";
import { usePeriTaskSelection } from "./internal/use-peri-task-selection";
import { useUserInputQueueActions } from "./internal/use-user-input-queue-actions";

/** 稳定空数组：会话未加载时窗口 hook 不应因新的空数组引用重复计算。 */
const EMPTY_STRUCTURED_MESSAGES: StructuredMessage[] = [];

export type { ChatInterfaceHandle } from "./chat-interface-types";

/** ChatInterface 组件。复制自源 `ChatInterface.tsx`；纯化改动点见文件头。 */
export const ChatInterface = forwardRef<ChatInterfaceHandle, ChatInterfaceProps>(function ChatInterface(
  {
    agentId,
    readonly,
    rcsSessionId,
    detailSessionId,
    onSessionCreated,
    scenePrompt,
    contextKey,
    onPromptComplete: _onPromptComplete,
    sessionState,
    renderBody,
    renderBodyKey,
    chatState,
    onSendPrompt,
    onCancel,
    onCreateSession,
    onRespondPermission,
    onRespondQuestion,
    availableCommands,
    availableModes,
    currentModeId,
    onSetMode,
    supportsModeSelection: _supportsModeSelection,
    supportsImages,
    modelName,
    tokenUsage,
    periTasks = [],
    periTasksLoaded = false,
    renderPeriTaskDetail,
    connectionState,
    boundMcps = [],
    projectEntries,
    hasEarlierHistory = false,
    historyLoading = false,
    historyScopeKey,
    onLoadEarlierHistory,
    flushContext,
    onNotice,
    supportsUserInputQueue,
    userInputQueue,
    onEnqueueUserInput,
    onDispatchUserInputs,
    onTakebackUserInput,
    onStatsChange,
    onOpenWorkspaceFile,
    uploadFiles,
    compressImage,
    renderFilePicker,
    subscribeExternal,
  },
  ref,
) {
  const { t } = useTranslation(UI_COMPONENTS_NS);

  // ── YJS-driven computed state ──

  // 从 Yjs chatState 获取当前活跃会话 ID
  const activeSessionId = chatState?.activeSessionId ?? null;
  const composerContextScope = rcsSessionId ?? activeSessionId ?? undefined;

  // 从 Yjs sessionState 计算 loading 状态
  const isLoading = sessionState?.loading != null;

  // turn 是否可取消（accepting/running/awaiting_permission）：驱动 ChatComposer 停止按钮。
  // 与 loading 正交——running 正文流式输出期间 loading 保持非空（输出中指示器不消失），
  // 停止按钮可用性必须由 canCancel 独立保证，不可回退到 Send 按钮
  const canCancel = sessionState?.canCancel ?? false;

  // 会话系统就绪（可输入）：session.status 仅在 create/load 成功后投影为 "ready"，
  // 无历史会话时为 null——此时输入框必须可用，由提交链路懒创建会话
  // （否则无会话场景输入被禁用、懒创建永不触发，页面死锁在"等待会话..."）。
  // 仅明确处于 "initializing"（会话系统初始化中，当前 acp-link 不下发该会话级
  // 状态，保留为防御分支）时禁用输入；turn 展示态只驱动 loading/canCancel。
  const sessionReady = sessionState?.sessionStatus !== "initializing";

  // 从 Yjs structuredMessages 计算渲染用的 ThreadEntry[]
  // 数据层窗口先截到最近 100 条，投影函数与 ChatView 只处理窗口内条目；更早内容由“显示更早”分批揭示。
  const structuredMessages = sessionState?.structuredMessages;
  // 数据窗口与正文重挂载必须使用同一个换代键，避免只换代其中一个。
  const effectiveHistoryScopeKey = historyScopeKey ?? rcsSessionId ?? detailSessionId ?? activeSessionId ?? null;
  const timelineWindow = useChatMessageWindow(
    structuredMessages ?? EMPTY_STRUCTURED_MESSAGES,
    effectiveHistoryScopeKey,
    {
      hasEarlierHistory,
      historyLoading,
      onLoadEarlierHistory,
    },
  );
  const renderEntries: ThreadEntry[] = useMemo(() => {
    if (!timelineWindow.visible.length || !projectEntries) return [];
    return projectEntries(timelineWindow.visible);
  }, [timelineWindow.visible, projectEntries]);

  // ── Refs & retained local state (YJS does not yet carry these fields) ──

  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 追踪用户主动取消操作，避免取消后触发错误提示
  const userCancelledRef = useRef(false);
  // ACP 返回的真实 token 用量（prompt/complete 响应），供输入岛上下文计展示
  const [promptUsage, setPromptUsage] = useState<TokenUsage | null>(null);

  // Notify parent when active session changes
  // （源同时把会话 ID 写入 localStorage 键 `acp_last_session_<agentId>`；该持久化属宿主策略，已移出组件，
  //   宿主可在此回调中自行落盘。）
  const notifiedSessionRef = useRef<string | null>(null);
  useEffect(() => {
    // 回调引用变化不是会话创建；否则父组件重渲染会把待归属意图消费到旧会话。
    if (activeSessionId && activeSessionId !== notifiedSessionRef.current) {
      notifiedSessionRef.current = activeSessionId;
      onSessionCreated?.(activeSessionId);
    }
    if (!activeSessionId) notifiedSessionRef.current = null;
  }, [activeSessionId, onSessionCreated]);

  // ── Core operations ──

  const resetThreadState = useCallback(() => {
    setErrorMessage(null);
    if (errorTimerRef.current) {
      clearTimeout(errorTimerRef.current);
      errorTimerRef.current = null;
    }
    userCancelledRef.current = false;
    setPromptUsage(null);
  }, []);

  /**
   * 请求创建会话并归一化结果：`onCreateSession` 的返回值是本页本次创建的**回执**
   * （宿主未升级时可能是 `void`，按「无回执」处理）。
   *
   * 失败与成功都返回 `null`/session id 而不是抛错：调用方（`newSession`）需要的是
   * 「这次创建有没有确认结果」，异常在这里收敛成提示 + `console.error` 诊断上下文。
   */
  const requestCreateSession = useCallback(async (): Promise<string | null> => {
    try {
      const receipt = await onCreateSession();
      return typeof receipt === "string" && receipt.length > 0 ? receipt : null;
    } catch (error) {
      console.error("[ChatInterface] 新建会话失败", error);
      onNotice?.({ level: "error", message: t("chat.components.chatInterface.sessionCreateFailed") });
      return null;
    }
  }, [onCreateSession, onNotice, t]);
  // ── 输入岛外部事件的包内环路 ──
  // 空状态建议提示词与消息「引用」由 ChatView 产生、ChatComposer 消费，源实现经 window
  // 自定义事件回环；这里把包内事件并入宿主注入的订阅通道（见 `./internal/use-composer-input-bridge`）。
  const { subscribe: composerSubscribe, emit: emitComposerInput } = useComposerInputBridge(subscribeExternal);

  // 建议提示词：替换草稿正文（ChatComposer 侧语义）。
  const handleApplySuggestedPrompt = useCallback(
    (prompt: string) => emitComposerInput({ type: "suggested-prompt", prompt }),
    [emitComposerInput],
  );

  // 消息引用：追加一条待发送引用（配额判断与截断在 ChatComposer 内）。
  const handleQuote = useCallback(
    (text: string) => emitComposerInput({ type: "quote", quote: { text } }),
    [emitComposerInput],
  );

  // ── 待发送队列（peri steer）──
  // 队列只读 Session Doc 投影（不另建本地队列状态）：三个操作发出控制面 action，界面等 Y.Doc 回推收敛。
  // 「取回」把草稿交回输入岛：输入岛在已有正文后换行追加（判定在 ChatComposer 侧，那里才读得到半受控草稿）。
  const queue = useUserInputQueueActions({
    supportsUserInputQueue,
    queue: userInputQueue,
    onEnqueueUserInput,
    onDispatchUserInputs,
    onTakebackUserInput,
    restoreDraft: useCallback(
      (text: string) => emitComposerInput({ type: "restore-draft", prompt: text }),
      [emitComposerInput],
    ),
    actionFailedMessage: t("chat.components.userInputQueue.actionFailed"),
  });

  // 提交分流（peri steer 交互 1）：队列可用且（turn 运行中 或 队列非空）时，提交入队而不是直发——
  // 运行中提交不打断当前执行；队列非空时也不越过队首直接插队。
  const queueSubmitActive = queue.enabled && (isLoading || queue.hasItems);

  // 提交链路（归一化 ContentBlock[] + 无会话时缓存 prompt 并等待就绪）
  const handleChatInputSubmit = useChatInputSubmit({
    isLoading,
    activeSessionId,
    queueSubmitActive,
    onEnqueuePrompt: queue.enqueue,
    scenePrompt,
    contextScope: composerContextScope,
    flushContext,
    // 输入岛与发送边界共用同一个压缩端口（缺这里发送路径就丢失 >2MiB 图片的二次压缩）
    compressImage,
    onCreateSession,
    onSendPrompt,
    onNotice,
    imagePrepareFailedMessage: t("chat.components.composerAssets.prepareImageFailed"),
    sessionCreateFailedMessage: t("chat.components.chatInterface.sessionCreateFailed"),
    sendPromptFailedMessage: t("chat.components.chatInterface.sendPromptFailed"),
  });

  // 只读或会话未就绪时为空操作；其余交给完整提交链路（懒创建、入队、flushContext）。
  const handleSubmitText = useCallback(
    (text: string) => {
      if (readonly || !sessionReady || !text.trim()) return;
      return handleChatInputSubmit({ text });
    },
    [readonly, sessionReady, handleChatInputSubmit],
  );

  // OpenUI 按钮动作：`open_url` 交给浏览器，其余动作按用户消息走同一条提交链路
  // （无会话懒创建、运行中入队、失败回执都由 `useChatInputSubmit` 处理，这里不绕过它）。
  // 可用性与输入岛一致：只读、会话未就绪或 turn 运行中都禁用；`send` 入口再同步校验一次，
  // 避免 handler 在状态切换的同一帧里被已渲染的按钮触发。
  const openUIAction = useMemo<OpenUIActionHandler>(
    () => ({
      enabled: !isLoading && !readonly && sessionReady,
      send: (event) => {
        if (readonly || !sessionReady || isLoading) return;
        if (event.type === "open_url") {
          openExternalUrl(event.params.url);
          return;
        }
        const text = composeOpenUIActionMessage(event);
        if (text) void handleChatInputSubmit({ text });
      },
    }),
    [isLoading, readonly, sessionReady, handleChatInputSubmit],
  );

  // Todo 面板状态 — 从当前聊天渲染条目中提取最新 TodoWrite 工具调用。
  // 使用 renderEntries 而不是直接读取 structuredMessages，确保输入框上方的 Todo
  // 列表与当前消息投影保持一致；执行计划等非消息条目不会影响此列表。
  const todoItems = useMemo(() => deriveTodoItems(renderEntries), [renderEntries]);

  // 会话内被 Agent 修改过的文件列表 — 供状态面板展示与统计摘要回调消费
  const changedFiles = useMemo(() => extractChangedFiles(renderEntries), [renderEntries]);

  // 会话统计摘要出口。源实现经 ChatStatsDispatcher 派发 window `chat:stats`
  // （幂等签名跳过 / 1s trailing 节流 / 卸载时 flush 补发最终态），纯化后由宿主决定节流策略
  // （宿主可直接复用 `ChatStatsDispatcher` 作为 onStatsChange 的实现）。
  useEffect(() => {
    onStatsChange?.({
      agentName: agentId,
      modelName,
      entryCount: structuredMessages?.length ?? renderEntries.length,
      changedFiles,
    });
  }, [agentId, modelName, renderEntries, changedFiles, onStatsChange, structuredMessages?.length]);

  // =============================================================================
  // User Actions
  // =============================================================================

  // Creates a new session by clearing current state and calling new_session
  const handleNewSession = useCallback(async (): Promise<string | null> => {
    // 正在等待 agent 响应时，阻止新建会话以避免状态混乱
    if (isLoading) {
      onNotice?.({ level: "warning", message: t("chat.components.acpMain.chatBusy") });
      return null;
    }

    resetThreadState();
    // Create new session — YJS will update chatState.activeSessionId
    return requestCreateSession();
  }, [isLoading, resetThreadState, requestCreateSession, t, onNotice]);

  // 当 contextKey 变化时自动开始新会话（仅在 contextKey 有值且发生变化时触发）
  const contextKeyRef = useRef(contextKey);
  useEffect(() => {
    if (contextKey !== undefined && contextKeyRef.current !== undefined && contextKeyRef.current !== contextKey) {
      // 自动新建不消费回执（没有归属要绑定）；失败提示已在 handleNewSession 内收敛。
      void handleNewSession();
    }
    contextKeyRef.current = contextKey;
  }, [contextKey, handleNewSession]);

  useImperativeHandle(
    ref,
    () => ({
      newSession: handleNewSession,
      isLoading,
    }),
    [handleNewSession, isLoading],
  );

  // Cancel handler - send cancel notification to agent.
  // Tool call status updates come from YJS sessionState.
  const handleCancel = useCallback(() => {
    // 标记为用户主动取消，后续错误提示不弹出
    userCancelledRef.current = true;
    // Send cancel notification to server (which forwards to agent)
    onCancel();
    // Note: isLoading is now computed from YJS sessionState.loading.
    // The server will clear loading state upon cancel completion.
    // Safety: if agent is dead and loading never clears, server handles the timeout.
  }, [onCancel]);

  // =============================================================================
  // Render helpers
  // =============================================================================

  // Collect pending permissions from YJS chatState
  // ask-user-question 由 QuestionPanel 承接：过滤判定由本层注入（源实现在 lib 内固定过滤，
  // 包内改为注入以保证 lib 不依赖宿主分类器）。
  const pendingPermissions = useMemo(
    () =>
      derivePendingPermissions(chatState?.permissions, {
        shouldSuppress: (tool) => classifyToolSemantic({ name: tool }) === "ask-user-question",
      }),
    [chatState?.permissions],
  );

  // AskUserQuestion 待应答问题（Session Doc pendingQuestions 投影，已过滤 pending+未过期）：
  // 依赖收窄到 Map 引用本身（快照中其他字段变化不触发重建）
  const pendingQuestions = useMemo(() => {
    const map = sessionState?.pendingQuestions;
    if (!map || map.size === 0) return [];
    return Array.from(map.values());
  }, [sessionState?.pendingQuestions]);

  // 按 Ctrl + Alt + Shift + D 即时输出当前完整状态快照。对象结构全部保留，
  // 仅递归遮蔽密钥、token、密码、cookie 等敏感字段。
  useChatDebugSnapshot(() => ({
    capturedAt: new Date(),
    props: {
      agentId,
      readonly,
      rcsSessionId,
      detailSessionId,
      availableCommands,
      availableModes,
      currentModeId,
      supportsImages,
      modelName,
      tokenUsage,
      periTasks,
      periTasksLoaded,
      connectionState,
    },
    derivedState: {
      activeSessionId,
      isLoading,
      canCancel,
      sessionReady,
      pendingPermissions,
      pendingQuestions,
      renderEntries,
      promptUsage,
      errorMessage,
    },
    chatState,
    sessionState,
  }));

  // 按会话与 taskId 读取最新投影，不持有会在流式更新后陈旧的任务对象。
  const taskScope = `${rcsSessionId ?? ""}:${activeSessionId ?? ""}`;
  const { task: selectedPeriTask, select, close } = usePeriTaskSelection(taskScope, periTasks);

  return (
    <OpenUIActionProvider value={openUIAction}>
      <div className="chat-interface-root flex h-full min-w-0 min-h-0 flex-1 overflow-hidden">
        {/* chat-interface-column 是「唯一高度链」的语义钩子：高度链的声明已随 2026-09-28「伪深层」清理
          就近取档到本行工具类与根节点 `.chat-interface-root`（两侧同名 `chat-layout.css` 同批清空删除）。 */}
        <div className="chat-interface-column relative flex flex-1 min-h-0 min-w-0 flex-col overflow-hidden bg-white">
          {/* Peri Task 详情抽屉（宿主渲染；未注入时任务行只读） */}
          {renderPeriTaskDetail && selectedPeriTask ? renderPeriTaskDetail(selectedPeriTask, close) : null}

          {/* Chat messages — unified ChatView */}
          <ChatView
            entries={renderEntries}
            isLoading={isLoading && !sessionReady ? false : isLoading}
            emptyTitle={sessionReady ? t("chat.components.chatEmpty.startConversation") : undefined}
            emptyDescription={sessionReady ? t("chat.components.chatEmpty.startConversationDesc") : undefined}
            sessionId={rcsSessionId ?? activeSessionId ?? undefined}
            envId={agentId}
            onOpenWorkspaceFile={onOpenWorkspaceFile}
            onApplySuggestedPrompt={handleApplySuggestedPrompt}
            onQuote={handleQuote}
            hasEarlierHistory={timelineWindow.hasEarlier}
            earlierMessageCount={timelineWindow.hiddenCount}
            historyLoading={timelineWindow.loading}
            onLoadEarlierHistory={timelineWindow.loadEarlier}
            preWindowed
            renderBody={renderBody}
            renderBodyKey={renderBodyKey}
            sessionState={sessionState}
            historyScopeKey={effectiveHistoryScopeKey}
            readonly={readonly}
            sessionReady={sessionReady}
            onSubmitText={handleSubmitText}
          />

          <div className="relative z-20 shrink-0 bg-white">
            {/* 交互区域只显示一种状态：阻塞型权限/提问覆盖非阻塞任务状态。 */}
            {pendingPermissions.length > 0 ? (
              <PermissionPanel requests={pendingPermissions} onRespond={onRespondPermission} />
            ) : pendingQuestions.length > 0 ? (
              // 提问卡片与输入岛同源、但不相等：先套输入岛的宽度容器，再按每侧一条台阶收进
              // （两个常量都定义在 `../composer/ChatComposer`）；卡片自身不声明宽度。
              // 2026-09-24：此前它沿用 `panels/chat-interaction-region.css` 的 px 台阶
              // `min(756px, calc(100% - 64px))`——那条是写死的 px，与输入岛宽度不同源，宽屏下比输入岛宽、
              // 中宽屏下 `calc(100% - 64px)` 近似拉满（用户反馈「卡片横跨整个聊天区」）。
              // 权限卡片仍走那条旧台阶：本次范围只含提问卡片（同样是一层包装即可切换，未顺手改）。
              <div className={CHAT_COMPOSER_WIDTH_CLASS}>
                <div className={CHAT_COMPOSER_TOP_CARD_INSET_CLASS}>
                  <QuestionPanel questions={pendingQuestions} onRespond={onRespondQuestion} />
                </div>
              </div>
            ) : (
              // 状态面板与下方的输入岛同源、但不相等：先套输入岛的宽度容器，再按每侧一条台阶收进
              // （`CHAT_COMPOSER_WIDTH_CLASS` + `CHAT_COMPOSER_TOP_CARD_INSET_CLASS`，两个常量都定义在
              // `../composer/ChatComposer`）。面板自身不声明宽度——差只来自这一条台阶，没有第二套口径
              //（2026-09-23：此前面板自带一条与输入岛不同源的 px 台阶，先改成等宽，再改为每侧 5 刻度）。
              <div className={CHAT_COMPOSER_WIDTH_CLASS}>
                <div className={CHAT_COMPOSER_TOP_CARD_INSET_CLASS}>
                  <ChatStatusPanel
                    todos={todoItems}
                    tasks={periTasks}
                    tasksLoaded={periTasksLoaded}
                    reconnecting={Boolean(connectionState && connectionState !== "connected")}
                    changedFiles={changedFiles}
                    onOpenTask={renderPeriTaskDetail ? select : undefined}
                    onPreviewFile={
                      agentId && onOpenWorkspaceFile ? (path) => onOpenWorkspaceFile(agentId, path) : undefined
                    }
                  />
                </div>
              </div>
            )}

            {/* 待发送队列（peri steer）：贴在输入岛上方，与状态面板同宽同台阶。
              有失败提示时即使队列为空也要渲染——否则「第一次入队就没送达」的提示无处可见。 */}
            {queue.enabled && (queue.hasItems || queue.failure) && (
              <div className={CHAT_COMPOSER_WIDTH_CLASS}>
                <div className={CHAT_COMPOSER_TOP_CARD_INSET_CLASS}>
                  <UserInputQueuePanel
                    items={queue.items}
                    queuedIds={queue.queuedIds}
                    canDispatch={queue.canDispatch}
                    canTakeback={queue.canTakeback}
                    onDispatch={queue.dispatch}
                    onTakeback={queue.takeback}
                    failure={queue.failure}
                    onDismissFailure={queue.dismissFailure}
                  />
                </div>
              </div>
            )}

            {/* Error banner */}
            {errorMessage && (
              <div className="mx-auto max-w-3xl w-full px-4 sm:px-8 pb-1">
                <div className="rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 px-3 py-2 text-sm text-red-700 dark:text-red-300 flex items-center justify-between">
                  <span>{errorMessage}</span>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => setErrorMessage(null)}
                    className="ml-2 h-6 w-6 text-red-500 hover:text-red-700 dark:text-red-400 dark:hover:text-red-200 flex-shrink-0"
                  >
                    {"\u00D7"}
                  </Button>
                </div>
              </div>
            )}

            {/* ChatComposer — 玻璃磨砂命令岛，整合输入框 + 元信息条 */}
            {!readonly && (
              <div className="flex-shrink-0">
                <ChatComposer
                  onSubmit={handleChatInputSubmit}
                  isLoading={isLoading}
                  onInterrupt={handleCancel}
                  canCancel={canCancel}
                  queueSubmitEnabled={queue.enabled}
                  disabled={!sessionReady}
                  placeholder={
                    sessionReady
                      ? t("chat.components.chatInterface.agentPlaceholder")
                      : t("chat.components.chatInterface.waitingSession")
                  }
                  supportsImages={supportsImages}
                  commands={availableCommands.length > 0 ? availableCommands : undefined}
                  mcps={boundMcps}
                  contextScope={composerContextScope}
                  fileQuoteSessionId={activeSessionId}
                  availableModes={availableModes}
                  currentModeId={currentModeId}
                  onModeChange={onSetMode}
                  contextUsage={tokenUsage ?? promptUsage}
                  onNewSession={handleNewSession}
                  showNewSession={renderEntries.length > 0}
                  modelName={modelName}
                  uploadFiles={uploadFiles}
                  compressImage={compressImage}
                  renderFilePicker={renderFilePicker}
                  subscribeExternal={composerSubscribe}
                  onNotice={onNotice}
                />
              </div>
            )}
          </div>
          {readonly && (
            <div className="flex-shrink-0">
              <div className="max-w-3xl mx-auto w-full px-4 sm:px-8 py-3 text-center">
                <span className="text-xs text-text-muted">{t("chat.components.chatInterface.readonlyMode")}</span>
              </div>
            </div>
          )}
        </div>
      </div>
    </OpenUIActionProvider>
  );
});
