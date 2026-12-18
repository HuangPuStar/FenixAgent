import "./ChatView.css";

import React, { useCallback, useEffect, useInsertionEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { UI_COMPONENTS_NS } from "../../i18n/namespace";
import { Conversation } from "../primitives/conversation";
import type { AgentSkillInfo } from "../shell/AgentBadge";
import { SubAgentToolCallGroupContext } from "../timeline/sub-agent-tool-call-context";
import { ToolCallGroup } from "../timeline/ToolCallGroup";
import type { SessionStateSnapshot, ThreadEntry, ToolCallEntry } from "../types";
import { ChatBodyHost } from "./chat-body-host";
import type { ChatBodyRenderer, TimelineScrollAnchor } from "./chat-body-slot";
import { useChatRenderWindow } from "./chat-render-window";
import { DefaultChatBody, type DefaultChatBodyProps } from "./default-chat-body";
import type { CardEmitter } from "./internal/card-emitter";

// =============================================================================
// 统一聊天视图 — Anthropic 编辑式排版
// 无气泡间距，用垂直 rhythm 区分消息块
// =============================================================================

interface ChatViewProps {
  entries: ThreadEntry[];
  isLoading?: boolean;
  emptyTitle?: string;
  emptyDescription?: string;
  agentName?: string;
  agentDescription?: string;
  agentSkills?: AgentSkillInfo[];
  sessionId?: string;
  envId?: string;
  /** 注入到每条助手消息的卡片事件通道（未注入时各消息自建实例）。 */
  cardEmitter?: CardEmitter;
  /** 点击空状态建议提示词时回调，替代源实现的 `chat:apply-suggested-prompt` window 自定义事件。 */
  onApplySuggestedPrompt?: (prompt: string) => void;
  /** 消息「引用」动作回调，替代源实现的 `chat:quote` window 自定义事件。 */
  onQuote?: (text: string, sessionId?: string) => void;
  /** 消息正文中工作区文件引用的打开回调（宿主负责预览路由）。 */
  onOpenWorkspaceFile?: (envId: string, path: string) => void;
  /** 空状态品牌图地址，默认与源实现一致：宿主 `public/brand/fenix-agent-logo-mark.png`。 */
  emptyLogoSrc?: string;
  /** 协议层仍有更早历史可加载（未订阅块或投影窗口外条目）。 */
  hasEarlierHistory?: boolean;
  /** 上层数据窗口已加载但尚未展示的条目数；用于按钮文案。 */
  earlierMessageCount?: number;
  /** 协议层更早历史加载中。 */
  historyLoading?: boolean;
  /** 显式加载协议层更早历史。 */
  onLoadEarlierHistory?: () => void;
  /** 上层已经把 entries 截成窗口；true 时本组件不再做第二层窗口，避免“揭示后又被裁掉”。 */
  preWindowed?: boolean;
  /** 可选：整段替换正文；引用应保持稳定，未传入时保持原版正文。 */
  renderBody?: ChatBodyRenderer;
  /** 同一 renderBody 引用下的视图标识；变化时重挂载自定义正文并恢复滚动锚点。 */
  renderBodyKey?: string;
  /** 与原版正文共用的会话状态；未传入或未连接时为 null。 */
  sessionState?: SessionStateSnapshot | null;
  /** 会话/投影换代键，未指定时使用 sessionId。 */
  historyScopeKey?: string | null;
  /** 只读模式；自定义正文的 onSubmitText 在此模式下为空操作。 */
  readonly?: boolean;
  /** 会话系统是否就绪；未就绪时 onSubmitText 为空操作。 */
  sessionReady?: boolean;
  /** 经外壳完整提交链路发送纯文本（无会话懒创建、运行中入队等由外壳处理）。 */
  onSubmitText?: (text: string) => Promise<void> | void;
}

function renderSubAgentToolGroup(entries: ToolCallEntry[]) {
  return <ToolCallGroup entries={entries} />;
}

/**
 * 统一聊天视图（消息时间线 + 空状态 + 加载指示 + 选区动作 + 提示词导航）。
 *
 * 复制自 `packages/agent-runtime/web/components/chat/ChatView.tsx`（旧路径，已于 2026-09-21 由 f2741a82d 删除）。
 * 纯化改动点：
 * - `@/components/ai-elements/conversation` → 包内 `../primitives/conversation`；`@/src/lib/*` → 包内相对路径。
 * - `chat:apply-suggested-prompt` / `chat:quote` window 自定义事件改为 `onApplySuggestedPrompt` /
 *   `onQuote` 回调 prop，并向下透传给消息气泡与选区动作。
 * - `AgentBadge` / `ToolCallGroup` / `SubAgentToolCallGroupContext` 为跨组依赖（shell、timeline 组），
 *   按最终路径导入；`useCardEmitter` 通道改为 `cardEmitter` 透传。
 * - i18n 命名空间收敛为包内单一命名空间并加 `chat.components.` 前缀；类名、DOM 结构与 memo
 *   比较器逻辑逐字保留（新增 props 一并纳入比较）。
 * - 原版正文拆到 `./default-chat-body`（独立 memo，不接收 `sessionState`）；本组件只保留滚动外壳、
 *   窗口计算与 `./chat-body-host` 分流。
 */
export const ChatView = React.memo(
  function ChatView({
    entries,
    isLoading = false,
    emptyTitle,
    emptyDescription,
    agentName,
    sessionId,
    envId,
    cardEmitter,
    onApplySuggestedPrompt,
    onQuote,
    onOpenWorkspaceFile,
    emptyLogoSrc,
    hasEarlierHistory = false,
    earlierMessageCount = 0,
    historyLoading = false,
    onLoadEarlierHistory,
    preWindowed = false,
    renderBody,
    renderBodyKey,
    sessionState,
    historyScopeKey,
    readonly = false,
    sessionReady = true,
    onSubmitText,
  }: ChatViewProps) {
    const { t } = useTranslation(UI_COMPONENTS_NS);
    const finalEmptyTitle = emptyTitle ?? t("chat.components.chatView.startConversation");
    const finalEmptyDescription = emptyDescription ?? t("chat.components.chatView.startConversationDesc");
    const effectiveHistoryScopeKey = historyScopeKey ?? sessionId ?? null;
    // 大基线只挂载最近 100 条，避免单次提交 >500ms；更早消息由用户显式加载。
    const {
      visible: visibleEntries,
      hiddenCount,
      loadEarlier,
    } = useChatRenderWindow(entries, effectiveHistoryScopeKey ?? undefined, !preWindowed);
    // 数据层已经截到 100 条时，ChatView 自身 hiddenCount 为 0；协议层还剩更早历史时仍要保留入口。
    const earlierCount = Math.max(hiddenCount, earlierMessageCount);
    const showEarlier = earlierCount > 0 || hasEarlierHistory;
    // 滚动按钮只关心是否存在用户消息，memo 化避免每次渲染全量扫描
    const hasUserMessages = useMemo(() => visibleEntries.some((e) => e.type === "user_message"), [visibleEntries]);
    const userEntries = useMemo(
      () =>
        visibleEntries.filter(
          (entry): entry is Extract<ThreadEntry, { type: "user_message" }> => entry.type === "user_message",
        ),
      [visibleEntries],
    );
    // 回退原版也会卸载正文。每次挂载都分配独立身份，切回相同视图时旧操作不能复活。
    const body = useMemo(
      () => ({ scope: effectiveHistoryScopeKey, renderBody, renderBodyKey }),
      [effectiveHistoryScopeKey, renderBody, renderBodyKey],
    );
    const [failure, setFailure] = useState<{ body: typeof body; anchor: TimelineScrollAnchor | null } | null>(null);
    const failed = failure?.body === body;
    useEffect(() => {
      setFailure((current) => (current?.body === body ? current : null));
    }, [body]);
    const actionScope = useMemo(
      () => ({ body, failed, active: false, submit: undefined as ChatViewProps["onSubmitText"] }),
      [body, failed],
    );
    const enabledSubmit = renderBody && !failed && !readonly && sessionReady ? onSubmitText : undefined;
    // 同代异步操作沿用作用域，提交入口变化时先撤销旧绑定，待本次提交生效后再启用。
    const binding = useMemo(
      () => ({
        publish() {
          actionScope.active = true;
          actionScope.submit = enabledSubmit;
        },
        revoke() {
          actionScope.active = false;
          actionScope.submit = undefined;
        },
      }),
      [actionScope, enabledSubmit],
    );
    useInsertionEffect(() => {
      binding.publish();
      return binding.revoke;
    }, [binding]);
    const isScopeActive = useCallback(() => actionScope.active, [actionScope]);
    const handleLoadEarlier = useCallback(() => {
      if (!actionScope.active) return;
      if (hiddenCount > 0) {
        loadEarlier();
        return;
      }
      onLoadEarlierHistory?.();
    }, [actionScope, hiddenCount, loadEarlier, onLoadEarlierHistory]);
    const draftActions = useMemo(
      () => ({
        openFile: onOpenWorkspaceFile
          ? (id: string, path: string) => {
              if (actionScope.active) onOpenWorkspaceFile(id, path);
            }
          : undefined,
        quote: onQuote
          ? (text: string, id?: string) => {
              if (actionScope.active) onQuote(text, id);
            }
          : undefined,
        suggest: onApplySuggestedPrompt
          ? (prompt: string) => {
              if (actionScope.active) onApplySuggestedPrompt(prompt);
            }
          : undefined,
      }),
      [actionScope, onQuote, onApplySuggestedPrompt, onOpenWorkspaceFile],
    );
    // 原版正文 props 对象保持引用稳定，renderDefault 只创建元素、不执行 Hooks。
    const defaultBodyProps = useMemo<DefaultChatBodyProps>(
      () => ({
        entries: visibleEntries,
        isLoading,
        emptyTitle: finalEmptyTitle,
        emptyDescription: finalEmptyDescription,
        agentName,
        emptyLogoSrc,
        onApplySuggestedPrompt: draftActions.suggest,
        hasEarlierHistory: showEarlier,
        earlierMessageCount: earlierCount,
        historyLoading,
        onLoadEarlierHistory: handleLoadEarlier,
        scrollToFirstNew: hiddenCount > 0,
        sessionId,
        envId,
        cardEmitter,
        onQuote: draftActions.quote,
        onOpenWorkspaceFile: draftActions.openFile,
      }),
      [
        visibleEntries,
        isLoading,
        finalEmptyTitle,
        finalEmptyDescription,
        agentName,
        emptyLogoSrc,
        draftActions,
        showEarlier,
        earlierCount,
        historyLoading,
        handleLoadEarlier,
        hiddenCount,
        sessionId,
        envId,
        cardEmitter,
      ],
    );
    const renderDefault = useCallback(() => <DefaultChatBody {...defaultBodyProps} />, [defaultBodyProps]);
    const submitText = useCallback((text: string) => actionScope.submit?.(text), [actionScope]);

    return (
      <SubAgentToolCallGroupContext.Provider value={renderSubAgentToolGroup}>
        <Conversation className="min-h-0 flex-1">
          <ChatBodyHost
            renderBody={failed ? undefined : renderBody}
            fallbackAnchor={failed ? failure.anchor : null}
            onFailure={(anchor) => setFailure({ body, anchor })}
            renderBodyKey={renderBodyKey}
            entries={visibleEntries}
            sessionState={sessionState ?? null}
            historyScopeKey={effectiveHistoryScopeKey}
            isScopeActive={isScopeActive}
            revokeBinding={binding.revoke}
            isLoading={isLoading}
            readonly={readonly}
            sessionReady={sessionReady}
            sessionId={sessionId}
            envId={envId}
            emptyTitle={finalEmptyTitle}
            emptyDescription={finalEmptyDescription}
            hasEarlierHistory={showEarlier}
            earlierMessageCount={earlierCount}
            historyLoading={historyLoading}
            onLoadEarlierHistory={handleLoadEarlier}
            onQuote={draftActions.quote}
            onApplySuggestedPrompt={draftActions.suggest}
            onOpenWorkspaceFile={draftActions.openFile}
            onSubmitText={onSubmitText ? submitText : undefined}
            hasUserMessages={hasUserMessages}
            userEntries={userEntries}
            renderDefault={renderDefault}
          />
        </Conversation>
      </SubAgentToolCallGroupContext.Provider>
    );
  },
  // 比较所有 prop 引用（含历史加载回调），因为调用方现在传入稳定 useCallback
  areChatViewPropsEqual,
);

/**
 * ChatView 的 memo 比较器：必须覆盖全部会影响渲染的 props。
 *
 * 调用方传入稳定回调；漏比历史加载相关 props 会让按钮在 `historyLoading` / 数量变化时
 * 停留在旧状态，因此这几项与渲染窗口开关一并纳入。
 *
 * `sessionState` 只在自定义正文启用时参与比较：未传 `renderBody` 时它不影响原版正文，
 * 会话快照更新不得击穿原版渲染防线。
 */
function areChatViewPropsEqual(prev: Readonly<ChatViewProps>, next: Readonly<ChatViewProps>): boolean {
  return (
    prev.entries === next.entries &&
    prev.isLoading === next.isLoading &&
    prev.emptyTitle === next.emptyTitle &&
    prev.emptyDescription === next.emptyDescription &&
    prev.agentName === next.agentName &&
    prev.agentDescription === next.agentDescription &&
    prev.agentSkills === next.agentSkills &&
    prev.sessionId === next.sessionId &&
    prev.envId === next.envId &&
    prev.cardEmitter === next.cardEmitter &&
    prev.onApplySuggestedPrompt === next.onApplySuggestedPrompt &&
    prev.onQuote === next.onQuote &&
    prev.onOpenWorkspaceFile === next.onOpenWorkspaceFile &&
    prev.emptyLogoSrc === next.emptyLogoSrc &&
    prev.hasEarlierHistory === next.hasEarlierHistory &&
    prev.earlierMessageCount === next.earlierMessageCount &&
    prev.historyLoading === next.historyLoading &&
    prev.onLoadEarlierHistory === next.onLoadEarlierHistory &&
    prev.preWindowed === next.preWindowed &&
    prev.renderBody === next.renderBody &&
    prev.renderBodyKey === next.renderBodyKey &&
    prev.historyScopeKey === next.historyScopeKey &&
    // 仅自定义正文消费这些字段；原版模式下忽略它们，避免队列/提交链路的状态变化击穿 memo。
    (!prev.renderBody ||
      (prev.readonly === next.readonly &&
        prev.sessionReady === next.sessionReady &&
        prev.onSubmitText === next.onSubmitText &&
        prev.sessionState === next.sessionState))
  );
}
