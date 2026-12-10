/** ChatInterface owns the conversation shell, input, permissions and submissions. */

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
    acceptTimelinePublicError,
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

  const activeSessionId = chatState?.activeSessionId ?? null;
  const composerContextScope = rcsSessionId ?? activeSessionId ?? undefined;

  const isLoading = sessionState?.loading != null;
  const canCancel = sessionState?.canCancel ?? false;
  const sessionReady = sessionState?.sessionStatus !== "initializing";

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

  // 运行中提交不打断当前执行，队列非空时也不能插队。
  const queueSubmitActive = queue.enabled && (isLoading || queue.hasItems);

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

  // OpenUI 与输入岛共用可用性及提交链路，不得绕过队列和错误回执。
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

  // Todo 跟随当前消息投影，而非窗口外的结构化消息。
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

  // 只依赖已过滤的待应答问题 Map，流式正文不重建问题列表。
  const pendingQuestions = useMemo(() => {
    const map = sessionState?.pendingQuestions;
    if (!map || map.size === 0) return [];
    return Array.from(map.values());
  }, [sessionState?.pendingQuestions]);

  // 调试快照保留对象结构，递归遮蔽凭据。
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

  const timelineBefore =
    renderTimeline && timelineWindow.hiddenCount > 0 ? structuredMessages?.[timelineWindow.hiddenCount - 1] : undefined;
  const timeline = useMemo(
    () =>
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
              sessionState?.acpSessionId,
            ]),
            agentId,
            sessionId: activeSessionId ?? undefined,
            snapshot: sessionState ?? undefined,
            before: timelineBefore,
            readonly: Boolean(readonly),
            historyReady: timelineHistoryReady ?? sessionState?.sessionStatus === "ready",
            hasLaterHistory,
            partialAfterTurnIds,
            sessionReady,
            connectionState,
            onQuote: handleQuote,
            onSuggest: handleApplySuggestedPrompt,
            authorizeFile: timelineAccessScope === undefined ? undefined : authorizeTimelineFile,
            acceptPublicError: acceptTimelinePublicError,
            onOpenFile: onOpenWorkspaceFile,
            openUI: openUIAction,
          }
        : undefined,
    [
      renderTimeline,
      timelineAccessScope,
      historyScopeKey,
      agentId,
      rcsSessionId,
      detailSessionId,
      activeSessionId,
      sessionState,
      timelineBefore,
      readonly,
      timelineHistoryReady,
      hasLaterHistory,
      partialAfterTurnIds,
      sessionReady,
      connectionState,
      handleQuote,
      handleApplySuggestedPrompt,
      authorizeTimelineFile,
      acceptTimelinePublicError,
      onOpenWorkspaceFile,
      openUIAction,
    ],
  );

  const taskScope = `${rcsSessionId ?? ""}:${activeSessionId ?? ""}`;
  const { task: selectedPeriTask, select, close } = usePeriTaskSelection(taskScope, periTasks);

  return (
    <OpenUIActionProvider value={openUIAction}>
      <div className="chat-interface-root flex h-full min-w-0 min-h-0 flex-1 overflow-hidden">
        <div className="chat-interface-column relative flex flex-1 min-h-0 min-w-0 flex-col overflow-hidden bg-white">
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
            timeline={timeline}
            preWindowed
          />

          <div className="relative z-20 shrink-0 bg-white">
            {pendingPermissions.length > 0 ? (
              <PermissionPanel requests={pendingPermissions} onRespond={onRespondPermission} />
            ) : pendingQuestions.length > 0 ? (
              <div className={CHAT_COMPOSER_WIDTH_CLASS}>
                <div className={CHAT_COMPOSER_TOP_CARD_INSET_CLASS}>
                  <QuestionPanel questions={pendingQuestions} onRespond={onRespondQuestion} />
                </div>
              </div>
            ) : (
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

            {/* 首次入队失败在没有队列项时也必须可见。 */}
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
