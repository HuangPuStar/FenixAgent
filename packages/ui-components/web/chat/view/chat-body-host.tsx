import React, { useEffect, useMemo, useRef, useState } from "react";
import { useStickToBottomContext } from "use-stick-to-bottom";
import { ConversationContent, ConversationScrollButtons } from "../primitives/conversation";
import type { SessionStateSnapshot, ThreadEntry } from "../types";
import type {
  ChatBodyRenderer,
  ChatBodyRenderProps,
  TimelineScrollAnchor,
  TimelineScrollAnchorHandle,
} from "./chat-body-slot";
import { ChatSelectionAction, PromptJumpRail } from "./chat-navigation-aids";
import { captureChatScrollAnchor, resolveChatScrollRestore } from "./chat-scroll-anchor";

interface ChatBodyHostProps {
  renderBody?: ChatBodyRenderer;
  renderBodyKey?: string;
  entries: readonly ThreadEntry[];
  sessionState: SessionStateSnapshot | null;
  historyScopeKey: string | null;
  isScopeActive: () => boolean;
  revokeBinding: () => void;
  isLoading: boolean;
  readonly: boolean;
  sessionReady: boolean;
  sessionId?: string;
  envId?: string;
  emptyTitle?: string;
  emptyDescription?: string;
  hasEarlierHistory: boolean;
  earlierMessageCount: number;
  historyLoading: boolean;
  onLoadEarlierHistory: () => void;
  onQuote?: (text: string, sessionId?: string) => void;
  onApplySuggestedPrompt?: (prompt: string) => void;
  onOpenWorkspaceFile?: (envId: string, path: string) => void;
  onSubmitText?: (text: string) => Promise<void> | void;
  hasUserMessages: boolean;
  userEntries: readonly Extract<ThreadEntry, { type: "user_message" }>[];
  renderDefault: () => React.ReactNode;
}

/**
 * 正文宿主：在滚动容器内分流原版 / 自定义正文，并提供滚动锚点与局部故障回退。
 *
 * 自定义正文启用时 `PromptJumpRail` 与 `ChatSelectionAction` 不挂载：两者分别依赖原版
 * `#chat-entry-*` DOM 约定、监听全局划词，在自定义卡片/表格视图中会失效或误触发。
 */
export function ChatBodyHost({
  renderBody,
  renderBodyKey,
  entries,
  sessionState,
  historyScopeKey,
  isScopeActive,
  revokeBinding,
  isLoading,
  readonly,
  sessionReady,
  sessionId,
  envId,
  emptyTitle,
  emptyDescription,
  hasEarlierHistory,
  earlierMessageCount,
  historyLoading,
  onLoadEarlierHistory,
  onQuote,
  onApplySuggestedPrompt,
  onOpenWorkspaceFile,
  onSubmitText,
  hasUserMessages,
  userEntries,
  renderDefault,
}: ChatBodyHostProps) {
  const { scrollRef, contentRef, isAtBottom, scrollToBottom, stopScroll, state } = useStickToBottomContext();
  // 失败只记忆最近一次失败的 (renderer, renderBodyKey, scope)：命中时保持原版回退，避免每次重渲染
  // 反复抛错；更换 renderer 引用或视图键后重新尝试。
  const [failure, setFailure] = useState<{
    renderer: ChatBodyRenderer;
    renderBodyKey?: string;
    scope: string | null;
    anchor: TimelineScrollAnchor | null;
  } | null>(null);
  const switchingAnchor = useRef<TimelineScrollAnchor | null>(null);
  const bodyFailed = Boolean(
    renderBody &&
      failure &&
      failure.renderer === renderBody &&
      failure.renderBodyKey === renderBodyKey &&
      failure.scope === historyScopeKey,
  );
  const customActive = Boolean(renderBody && !bodyFailed);

  // 切到其他渲染器、原版正文或换代后清除旧故障记录，确保切回原渲染器时可以重新尝试。
  // 用函数式更新读取最新 failure：同一提交内新渲染器也抛错时，不能把它的记录当成旧记录清掉。
  useEffect(() => {
    setFailure((current) => {
      if (!current) return current;
      const stale =
        current.renderer !== renderBody || current.renderBodyKey !== renderBodyKey || current.scope !== historyScopeKey;
      return stale ? null : current;
    });
  }, [historyScopeKey, renderBody, renderBodyKey]);

  const scrollAnchor = useMemo<TimelineScrollAnchorHandle>(() => {
    const captureAnchor = (): TimelineScrollAnchor | null => {
      // 滚动节点跨会话复用，旧句柄自身持有的换代键不足以证明它仍属于当前正文。
      if (!isScopeActive()) return null;
      const scroller = scrollRef.current;
      const content = contentRef.current;
      if (!scroller || !content) return null;
      // 滚动刚发生时 hook 的状态还可能是上一帧的；贴底由此刻的视口位置确认。
      return captureChatScrollAnchor({ scroller, content, historyScopeKey, atBottom: state.isNearBottom });
    };
    const restoreAnchor = (anchor: TimelineScrollAnchor | null) => {
      if (!isScopeActive() || !anchor || anchor.historyScopeKey !== historyScopeKey) return;
      const scroller = scrollRef.current;
      const content = contentRef.current;
      if (!scroller || !content) return;
      const target = resolveChatScrollRestore({ scroller, content, anchor });
      switch (target.type) {
        case "bottom":
          void scrollToBottom("instant");
          break;
        case "offset":
          stopScroll();
          scroller.scrollTop += target.delta;
          break;
        case "scroll-top":
          stopScroll();
          scroller.scrollTop = target.top;
          break;
        default:
          break;
      }
    };
    return {
      isAtBottom: () => isAtBottom,
      scrollToBottom: (behavior) => {
        if (isScopeActive()) void scrollToBottom(behavior);
      },
      captureAnchor,
      restoreAnchor,
    };
  }, [contentRef, historyScopeKey, isAtBottom, isScopeActive, scrollRef, scrollToBottom, state, stopScroll]);

  const renderProps = useMemo<ChatBodyRenderProps>(
    () => ({
      entries,
      sessionState,
      historyScopeKey,
      isLoading,
      readonly,
      sessionReady,
      sessionId,
      envId,
      emptyTitle,
      emptyDescription,
      hasEarlierHistory,
      earlierMessageCount,
      historyLoading,
      onLoadEarlierHistory,
      scrollAnchor,
      onQuote,
      onApplySuggestedPrompt,
      onOpenWorkspaceFile,
      onSubmitText,
      renderDefault,
    }),
    [
      entries,
      sessionState,
      historyScopeKey,
      isLoading,
      readonly,
      sessionReady,
      sessionId,
      envId,
      emptyTitle,
      emptyDescription,
      hasEarlierHistory,
      earlierMessageCount,
      historyLoading,
      onLoadEarlierHistory,
      scrollAnchor,
      onQuote,
      onApplySuggestedPrompt,
      onOpenWorkspaceFile,
      onSubmitText,
      renderDefault,
    ],
  );

  return (
    <ChatBodyScrollTransition
      renderer={renderBody}
      viewKey={renderBodyKey}
      customActive={customActive}
      scope={historyScopeKey}
      revokeBinding={revokeBinding}
      scrollAnchor={scrollAnchor}
      fallbackAnchor={bodyFailed ? (failure?.anchor ?? null) : null}
      switchingAnchor={switchingAnchor}
    >
      {!customActive && <PromptJumpRail entries={userEntries} />}
      <ConversationContent
        // 源 `.chat-conversation-content` 的声明；`sm:` 级重复是为了压过 `ConversationContent`
        // 自带的 `sm:py-12`（变体工具类在样式表里晚于基础工具类，仅写基础 `pt/pb` 会被它顶掉）。
        // 自定义正文解除原版窄栏（基类 `max-w-3xl`），由使用方自行控制宽屏布局。
        className={
          customActive
            ? "min-h-full w-full min-w-0 max-w-none gap-0 p-0 sm:p-0"
            : "min-h-full max-w-200 gap-0 pt-7.5 pb-2 sm:pt-7.5 sm:pb-2"
        }
        data-slot="chat-conversation-content"
      >
        {renderBody && customActive ? (
          <ChatBodyErrorBoundary
            key={JSON.stringify([historyScopeKey, renderBodyKey])}
            historyScopeKey={historyScopeKey}
            // 边界先渲染一帧原版正文承接故障，随后宿主 setFailure 接管并重挂载同一原版正文；视觉不闪。
            fallback={<ChatClassicFallback render={renderDefault} />}
            scrollAnchor={scrollAnchor}
            onError={(anchor) =>
              setFailure({
                renderer: renderBody,
                renderBodyKey,
                scope: historyScopeKey,
                anchor: anchor ?? switchingAnchor.current,
              })
            }
          >
            <CustomBodyHost renderBody={renderBody} props={renderProps} />
          </ChatBodyErrorBoundary>
        ) : (
          renderDefault()
        )}
        <ConversationScrollButtons hasUserMessages={hasUserMessages} />
      </ConversationContent>
      {!customActive && <ChatSelectionAction contextScope={sessionId} onQuote={onQuote} />}
    </ChatBodyScrollTransition>
  );
}

interface ChatBodyScrollTransitionProps {
  renderer?: ChatBodyRenderer;
  viewKey?: string;
  customActive: boolean;
  scope: string | null;
  revokeBinding: () => void;
  scrollAnchor: TimelineScrollAnchorHandle;
  fallbackAnchor: TimelineScrollAnchor | null;
  switchingAnchor: React.RefObject<TimelineScrollAnchor | null>;
  children: React.ReactNode;
}

/** 在旧正文 DOM 被替换前读位置，不依赖滚动事件，也不在 React 渲染阶段读 DOM。 */
class ChatBodyScrollTransition extends React.Component<ChatBodyScrollTransitionProps> {
  getSnapshotBeforeUpdate(previous: ChatBodyScrollTransitionProps): TimelineScrollAnchor | null {
    const { renderer, viewKey, customActive, scope } = this.props;
    const viewChanged =
      previous.renderer !== renderer || previous.viewKey !== viewKey || previous.customActive !== customActive;
    // 同时切视图和更换提交入口时，须在撤销前沿用旧句柄捕获锚点。
    const anchor =
      previous.scope === scope && viewChanged
        ? (this.props.fallbackAnchor ?? previous.scrollAnchor.captureAnchor())
        : null;
    // 子树的布局清理早于父级 insertion effect 清理，必须在 DOM 变更前撤销旧操作。
    if (previous.revokeBinding !== this.props.revokeBinding) previous.revokeBinding();
    this.props.switchingAnchor.current = anchor;
    return anchor;
  }

  componentDidUpdate(_previous: ChatBodyScrollTransitionProps, _state: unknown, anchor: TimelineScrollAnchor | null) {
    this.props.switchingAnchor.current = null;
    if (anchor) this.props.scrollAnchor.restoreAnchor(anchor);
  }

  render() {
    return this.props.children;
  }
}

/** 把渲染器当作组件元素渲染：更换 renderer 引用时由 React 重挂载，避免混用不同 hook 顺序。 */
function CustomBodyHost({ renderBody, props }: { renderBody: ChatBodyRenderer; props: ChatBodyRenderProps }) {
  return React.createElement(renderBody, props);
}

/** 故障回退时再构造原版正文，避免自定义正文路径提前生成元素树。 */
function ChatClassicFallback({ render }: { render: () => React.ReactNode }) {
  return <>{render()}</>;
}

/** 自定义正文的局部故障边界：失败时只回退原版正文，不暴露宿主动作。 */
class ChatBodyErrorBoundary extends React.Component<
  {
    historyScopeKey: string | null;
    fallback: React.ReactNode;
    children: React.ReactNode;
    scrollAnchor: TimelineScrollAnchorHandle;
    onError: (anchor: TimelineScrollAnchor | null) => void;
  },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  private failureAnchor: TimelineScrollAnchor | null = null;

  getSnapshotBeforeUpdate(previous: Readonly<typeof this.props>, previousState: Readonly<typeof this.state>) {
    // 内部状态抛错时，外层正文宿主尚未更新，必须在本边界移除原 DOM 前取锚点。
    return !previousState.failed && this.state.failed ? previous.scrollAnchor.captureAnchor() : null;
  }

  componentDidUpdate(
    _previous: Readonly<typeof this.props>,
    _previousState: Readonly<typeof this.state>,
    anchor: TimelineScrollAnchor | null,
  ) {
    this.failureAnchor = anchor;
  }

  componentDidCatch() {
    // 只记录非敏感诊断码与换代键；React 19 默认仍会把被边界捕获的错误输出到控制台，
    // 其 message 可能包含渲染入参片段，这里不重复输出原始错误。
    console.error("chat_body_renderer_error", { historyScopeKey: this.props.historyScopeKey });
    this.props.onError(this.failureAnchor);
    this.failureAnchor = null;
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
