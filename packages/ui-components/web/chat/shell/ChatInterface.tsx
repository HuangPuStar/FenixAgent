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

/** 组合会话正文、输入岛和上下文面板，切换正文时保持输入和待发队列。 */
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
    sessionState: snapshot,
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

  const activeSessionId = chatState?.activeSessionId ?? null;
  const composerContextScope = rcsSessionId ?? activeSessionId ?? undefined;

  const mismatched = (activeSessionId ?? "") !== (snapshot?.acpSessionId ?? "");
  const switching = Boolean(renderBody && mismatched);
  const sessionState = switching ? null : snapshot;
  const isLoading = sessionState?.loading != null;
  const canCancel = sessionState?.canCancel ?? false;
  // 仅提供 Chat Doc 的宿主仍可用原版输入框。两份快照确实冲突时保持禁用。
  const composerReady = !snapshot || (!mismatched && snapshot.sessionStatus !== "initializing");
  const sessionReady = !switching && composerReady;
  const instanceKey = JSON.stringify([agentId, rcsSessionId, detailSessionId]);
  const scopeKey = JSON.stringify([instanceKey, contextKey]);
  const writable = !readonly && composerReady;

  const structuredMessages = sessionState?.structuredMessages;
  // RCS 标识实例，同一实例内切换 ACP 会话也要重置窗口并撤销旧正文操作。
  const effectiveHistoryScopeKey =
    historyScopeKey ??
    JSON.stringify([agentId, rcsSessionId, detailSessionId, activeSessionId, snapshot?.acpSessionId]);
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

  const restoreDraft = useCallback(
    (text: string) => emitComposerInput({ type: "restore-draft", prompt: text }),
    [emitComposerInput],
  );
  const queue = useUserInputQueueActions({
    instanceKey,
    scopeKey,
    sessionId: activeSessionId,
    writable,
    supportsUserInputQueue,
    queue: userInputQueue,
    onEnqueueUserInput,
    onDispatchUserInputs,
    onTakebackUserInput,
    restoreDraft,
    actionFailedMessage: t("chat.components.userInputQueue.actionFailed"),
  });

  // 运行中提交不打断当前执行，队列非空时也不越过队首。
  const queueSubmitActive = queue.enabled && (isLoading || queue.hasItems);

  const recovery = useChatInputSubmit({
    instanceKey,
    isLoading,
    activeSessionId,
    pendingScopeKey: scopeKey,
    pendingEnabled: writable && !mismatched,
    composerEnabled: writable,
    connected: !connectionState || connectionState === "connected",
    queueSubmitActive,
    onEnqueuePrompt: queue.enqueue,
    scenePrompt,
    contextScope: composerContextScope,
    flushContext,
    compressImage,
    onCreateSession,
    onSendPrompt,
    onNotice,
    imagePrepareFailedMessage: t("chat.components.composerAssets.prepareImageFailed"),
    sessionCreateFailedMessage: t("chat.components.chatInterface.sessionCreateFailed"),
    sendPromptFailedMessage: t("chat.components.chatInterface.sendPromptFailed"),
  });

  const { submit: handleChatInputSubmit, draft, onDraftReplace } = recovery;
  const subscribeInput = useCallback<typeof composerSubscribe>(
    (handler) =>
      composerSubscribe((event) => {
        if (event.type === "suggested-prompt" && event.prompt) onDraftReplace();
        handler(event);
      }),
    [composerSubscribe, onDraftReplace],
  );

  const handleSubmitText = useCallback(
    (text: string) => {
      if (readonly || !sessionReady || !text.trim()) return;
      return handleChatInputSubmit({ text }, { requireCreateReceipt: true });
    },
    [readonly, sessionReady, handleChatInputSubmit],
  );

  // OpenUI 按钮在运行中禁用，正文文本提交仍可经队列发送。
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

  // 面板与正文共享窗口，避免把窗口外的工具调用算入当前进度。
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

  // AskUserQuestion 由提问面板承接，避免权限面板重复展示。
  const pendingPermissions = useMemo(
    () =>
      derivePendingPermissions(chatState?.permissions, {
        shouldSuppress: (tool) => classifyToolSemantic({ name: tool }) === "ask-user-question",
      }),
    [chatState?.permissions],
  );

  const pendingQuestions = useMemo(() => {
    const map = sessionState?.pendingQuestions;
    if (!map || map.size === 0) return [];
    return Array.from(map.values());
  }, [sessionState?.pendingQuestions]);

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
      hasUnsentDraft: Boolean(draft),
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
            isLoading={switching || (isLoading && sessionReady)}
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
            renderBody={switching ? undefined : renderBody}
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

            {draft ? (
              <div role="alert" className="mx-auto flex max-w-3xl flex-wrap items-center gap-2 px-4 pb-1 text-sm">
                {draft.kind !== "body" ? (
                  <>
                    <span>{t("chat.components.chatInterface.interrupted")}</span>
                    <Button size="sm" disabled={!recovery.retryEnabled} onClick={recovery.retryDirect}>
                      {t("chat.components.chatInterface.retrySend")}
                    </Button>
                  </>
                ) : (
                  <>
                    <span>
                      {draft.targetSessionId
                        ? t("chat.components.chatInterface.createdNotSent")
                        : t("chat.components.chatInterface.creationUnconfirmed")}
                    </span>
                    <Button size="sm" disabled={!recovery.canRestore} onClick={() => recovery.takeDraft(restoreDraft)}>
                      {t("chat.components.chatInterface.restoreDraft")}
                    </Button>
                  </>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={draft.kind !== "body" && recovery.retryBusy}
                  onClick={recovery.dismissDraft}
                >
                  {t("chat.components.chatInterface.discardDraft")}
                </Button>
              </div>
            ) : (
              recovery.hasOtherDraft && (
                <div role="status" className="mx-auto max-w-3xl px-4 pb-1 text-sm">
                  {t("chat.components.chatInterface.returnToRetry")}
                </div>
              )
            )}

            {!readonly && (
              <div className="flex-shrink-0">
                <ChatComposer
                  onSubmit={(message) => handleChatInputSubmit(message, { composer: true })}
                  draftEditorRef={recovery.composerRef}
                  onDraftChange={recovery.onDraftChange}
                  isLoading={isLoading}
                  onInterrupt={handleCancel}
                  canCancel={canCancel}
                  queueSubmitEnabled={queue.enabled}
                  disabled={!composerReady}
                  placeholder={
                    composerReady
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
                  subscribeExternal={subscribeInput}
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
