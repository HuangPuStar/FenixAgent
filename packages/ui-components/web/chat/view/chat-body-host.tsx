import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStickToBottomContext } from "use-stick-to-bottom";
import { ConversationContent, ConversationScrollButtons } from "../primitives/conversation";
import type { SessionStateSnapshot, ThreadEntry } from "../types";
import type {
  ChatBodyRenderer,
  ChatBodyRenderProps,
  TimelineScrollAnchor,
  TimelineScrollAnchorHandle,
} from "./chat-body-slot";
import { CHAT_SCROLL_ANCHOR_ATTR } from "./chat-body-slot";
import { ChatSelectionAction, PromptJumpRail } from "./chat-navigation-aids";

interface ChatBodyHostProps {
  renderBody?: ChatBodyRenderer;
  renderBodyKey?: string;
  entries: readonly ThreadEntry[];
  sessionState: SessionStateSnapshot | null;
  historyScopeKey: string | null;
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
  const { scrollRef, contentRef, isAtBottom, scrollToBottom } = useStickToBottomContext();
  // 失败只记忆最近一次失败的 (renderer, renderBodyKey, scope)：命中时保持原版回退，避免每次重渲染
  // 反复抛错；更换 renderer 引用或视图键后重新尝试。
  const [failure, setFailure] = useState<{
    renderer: ChatBodyRenderer;
    renderBodyKey?: string;
    scope: string | null;
  } | null>(null);
  const bodyFailed = Boolean(
    renderBody &&
      failure &&
      failure.renderer === renderBody &&
      failure.renderBodyKey === renderBodyKey &&
      failure.scope === historyScopeKey,
  );
  const customActive = Boolean(renderBody && !bodyFailed);

  const scrollAnchor = useMemo<TimelineScrollAnchorHandle>(() => {
    const captureAnchor = (): TimelineScrollAnchor | null => {
      if (isAtBottom) return { historyScopeKey, atBottom: true };
      const scroller = scrollRef.current;
      const content = contentRef.current;
      if (!scroller || !content) return null;
      const scrollerTop = scroller.getBoundingClientRect().top;
      for (const node of content.querySelectorAll<HTMLElement>(`[${CHAT_SCROLL_ANCHOR_ATTR}]`)) {
        const rect = node.getBoundingClientRect();
        if (rect.bottom <= scrollerTop) continue;
        const anchorKey = node.getAttribute(CHAT_SCROLL_ANCHOR_ATTR);
        if (!anchorKey) continue;
        return { historyScopeKey, atBottom: false, anchorKey, offsetTop: rect.top - scrollerTop };
      }
      return { historyScopeKey, atBottom: false, scrollTop: scroller.scrollTop };
    };
    const restoreAnchor = (anchor: TimelineScrollAnchor | null) => {
      if (!anchor || anchor.historyScopeKey !== historyScopeKey) return;
      if (anchor.atBottom) {
        void scrollToBottom("instant");
        return;
      }
      const scroller = scrollRef.current;
      const content = contentRef.current;
      if (!scroller || !content) return;
      if (anchor.anchorKey) {
        const node = content.querySelector<HTMLElement>(
          `[${CHAT_SCROLL_ANCHOR_ATTR}="${window.CSS.escape(anchor.anchorKey)}"]`,
        );
        if (node) {
          const scrollerTop = scroller.getBoundingClientRect().top;
          scroller.scrollTop += node.getBoundingClientRect().top - scrollerTop - (anchor.offsetTop ?? 0);
          return;
        }
      }
      if (anchor.scrollTop != null) scroller.scrollTop = anchor.scrollTop;
    };
    return {
      isAtBottom: () => isAtBottom,
      scrollToBottom: (behavior) => {
        void scrollToBottom(behavior);
      },
      captureAnchor,
      restoreAnchor,
    };
  }, [contentRef, historyScopeKey, isAtBottom, scrollRef, scrollToBottom]);

  // 切换视图（renderBodyKey 或 renderer 引用变化）时自动保持阅读位置：
  // 捕获必须在提交前完成——提交后旧视图 DOM 已被替换；恢复放到 useLayoutEffect，等新视图挂载后执行。
  const rendererIdentity = renderBody ? (renderBodyKey ?? renderBody) : null;
  const previousIdentityRef = useRef<{ identity: unknown; scope: string | null }>({
    identity: rendererIdentity,
    scope: historyScopeKey,
  });
  const pendingAnchorRef = useRef<TimelineScrollAnchor | null>(null);
  if (
    previousIdentityRef.current.identity !== rendererIdentity &&
    previousIdentityRef.current.scope === historyScopeKey
  ) {
    pendingAnchorRef.current = scrollAnchor.captureAnchor();
  }
  previousIdentityRef.current = { identity: rendererIdentity, scope: historyScopeKey };
  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    if (!anchor) return;
    pendingAnchorRef.current = null;
    scrollAnchor.restoreAnchor(anchor);
  });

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
    <>
      {!customActive && <PromptJumpRail entries={userEntries} />}
      <ConversationContent
        // 源 `.chat-conversation-content` 的声明；`sm:` 级重复是为了压过 `ConversationContent`
        // 自带的 `sm:py-12`（变体工具类在样式表里晚于基础工具类，仅写基础 `pt/pb` 会被它顶掉）。
        // 自定义正文解除原版窄栏（基类 `max-w-3xl`），由使用方自行控制宽屏布局。
        className={
          customActive
            ? "min-h-full w-full min-w-0 max-w-none"
            : "min-h-full max-w-200 gap-0 pt-7.5 pb-2 sm:pt-7.5 sm:pb-2"
        }
        data-slot="chat-conversation-content"
      >
        {renderBody && customActive ? (
          <ChatBodyErrorBoundary
            key={`${historyScopeKey ?? "none"}:${renderBodyKey ?? "default"}`}
            historyScopeKey={historyScopeKey}
            fallback={<ChatClassicFallback render={renderDefault} />}
            onError={() => setFailure({ renderer: renderBody, renderBodyKey, scope: historyScopeKey })}
          >
            <CustomBodyHost renderBody={renderBody} props={renderProps} />
          </ChatBodyErrorBoundary>
        ) : (
          renderDefault()
        )}
        <ConversationScrollButtons hasUserMessages={hasUserMessages} />
      </ConversationContent>
      {!customActive && <ChatSelectionAction contextScope={sessionId} onQuote={onQuote} />}
    </>
  );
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
    onError: () => void;
  },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch() {
    // 只记录非敏感诊断码与换代键，不输出渲染入参与原始错误内容。
    console.error("chat_body_renderer_error", { historyScopeKey: this.props.historyScopeKey });
    this.props.onError();
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
