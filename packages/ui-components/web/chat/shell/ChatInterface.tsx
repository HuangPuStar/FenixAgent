/** CE owns the conversation shell, input, permissions and submissions. */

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
    renderTimeline,
    hasLaterHistory = false,
    partialAfterTurnIds,
    timelineHistoryReady,
    timelineAccessScope,
    authorizeTimelineFile,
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

  // 从 Yjs chatState 获取当前活跃会话 ID
  const activeSessionId = chatState?.activeSessionId ?? null;
  const composerContextScope = rcsSessionId ?? activeSessionId ?? undefined;

  const isLoading = sessionState?.loading != null;
  const canCancel = sessionState?.canCancel ?? false;
  const sessionReady = sessionState?.sessionStatus !== "initializing";

  // 数据层窗口先截到最近 100 条，投影函数与 ChatView 只处理窗口内条目；更早内容由“显示更早”分批揭示。
  const structuredMessages = sessionState?.structuredMessages;
  const timelineWindow = useChatMessageWindow(
    structuredMessages ?? EMPTY_STRUCTURED_MESSAGES,
    historyScopeKey ?? rcsSessionId ?? detailSessionId ?? activeSessionId ?? null,
    { hasEarlierHistory, historyLoading, onLoadEarlierHistory },
  );
  const renderEntries: ThreadEntry[] = useMemo(() => {
    if (!timelineWindow.visible.length || !projectEntries) return [];
    return projectEntries(timelineWindow.visible);
  }, [timelineWindow.visible, projectEntries]);

  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 追踪用户主动取消操作，避免取消后触发错误提示
  const userCancelledRef = useRef(false);
  const [promptUsage, setPromptUsage] = useState<TokenUsage | null>(null);

  const notifiedSessionRef = useRef<string | null>(null);
  useEffect(() => {
    // 回调引用变化不是会话创建；否则父组件重渲染会把待归属意图消费到旧会话。
    if (activeSessionId && activeSessionId !== notifiedSessionRef.current) {
      notifiedSessionRef.current = activeSessionId;
      onSessionCreated?.(activeSessionId);
    }
    if (!activeSessionId) notifiedSessionRef.current = null;
  }, [activeSessionId, onSessionCreated]);

  const resetThreadState = useCallback(() => {
    setErrorMessage(null);
    if (errorTimerRef.current) {
      clearTimeout(errorTimerRef.current);
      errorTimerRef.current = null;
    }
    userCancelledRef.current = false;
    setPromptUsage(null);
  }, []);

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
  const { subscribe: composerSubscribe, emit: emitComposerInput } = useComposerInputBridge(subscribeExternal);

  const handleApplySuggestedPrompt = useCallback(
    (prompt: string) => emitComposerInput({ type: "suggested-prompt", prompt }),
    [emitComposerInput],
  );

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

  const changedFiles = useMemo(() => extractChangedFiles(renderEntries), [renderEntries]);

  useEffect(() => {
    onStatsChange?.({
      agentName: agentId,
      modelName,
      entryCount: structuredMessages?.length ?? renderEntries.length,
      changedFiles,
    });
  }, [agentId, modelName, renderEntries, changedFiles, onStatsChange, structuredMessages?.length]);

  const handleNewSession = useCallback(async (): Promise<string | null> => {
    // 正在等待 agent 响应时，阻止新建会话以避免状态混乱
    if (isLoading) {
      onNotice?.({ level: "warning", message: t("chat.components.acpMain.chatBusy") });
      return null;
    }

    resetThreadState();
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

  const handleCancel = useCallback(() => {
    // 标记为用户主动取消，后续错误提示不弹出
    userCancelledRef.current = true;
    onCancel();
  }, [onCancel]);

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
        <div className="chat-interface-column relative flex flex-1 min-h-0 min-w-0 flex-col overflow-hidden bg-white">
          {/* Peri Task 详情抽屉（宿主渲染；未注入时任务行只读） */}
          {renderPeriTaskDetail && selectedPeriTask ? renderPeriTaskDetail(selectedPeriTask, close) : null}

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
            timeline={
              renderTimeline
                ? {
                    renderer: renderTimeline,
                    scope: JSON.stringify([
                      timelineAccessScope,
                      historyScopeKey,
                      agentId,
                      rcsSessionId,
                      detailSessionId,
                      activeSessionId,
                    ]),
                    agentId,
                    sessionId: activeSessionId ?? undefined,
                    snapshot: sessionState ?? undefined,
                    before:
                      timelineWindow.hiddenCount > 0 ? structuredMessages?.[timelineWindow.hiddenCount - 1] : undefined,
                    readonly: Boolean(readonly),
                    historyReady: timelineHistoryReady ?? sessionState?.sessionStatus === "ready",
                    hasLaterHistory,
                    partialAfterTurnIds,
                    sessionReady,
                    connectionState,
                    onQuote: handleQuote,
                    onSuggest: handleApplySuggestedPrompt,
                    authorizeFile: authorizeTimelineFile,
                    onOpenFile: onOpenWorkspaceFile,
                    openUI: openUIAction,
                  }
                : undefined
            }
            preWindowed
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
