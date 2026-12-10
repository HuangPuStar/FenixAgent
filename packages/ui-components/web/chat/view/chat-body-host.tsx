import React, { useCallback, useMemo } from "react";
import { useStickToBottomContext } from "use-stick-to-bottom";
import { ConversationContent, ConversationScrollButtons } from "../primitives/conversation";
import type {
  ChatBodyRenderer,
  ChatBodyRenderProps,
  TimelineScrollAnchor,
  TimelineScrollAnchorHandle,
} from "../shell/chat-interface-types";
import type { SessionStateSnapshot, ThreadEntry } from "../types";

interface ChatBodyHostProps {
  bodyRenderer?: ChatBodyRenderer;
  entries: readonly ThreadEntry[];
  sessionState: SessionStateSnapshot;
  isLoading: boolean;
  sessionId?: string;
  emptyTitle?: string;
  emptyDescription?: string;
  hasEarlierHistory: boolean;
  earlierMessageCount: number;
  historyLoading: boolean;
  onLoadEarlierHistory: () => void;
  onQuote?: (text: string, sessionId?: string) => void;
  onOpenWorkspaceFile?: (envId: string, path: string) => void;
  hasUserMessages: boolean;
  historyScopeKey: string;
  classicBody: React.ReactNode;
}

/** 在滚动容器内提供正文锚点；自定义正文与原版共用同一个滚动节点。 */
export function ChatBodyHost({
  bodyRenderer,
  entries,
  sessionState,
  isLoading,
  sessionId,
  emptyTitle,
  emptyDescription,
  hasEarlierHistory,
  earlierMessageCount,
  historyLoading,
  onLoadEarlierHistory,
  onQuote,
  onOpenWorkspaceFile,
  hasUserMessages,
  historyScopeKey,
  classicBody,
}: ChatBodyHostProps) {
  const { scrollRef, contentRef, isAtBottom, scrollToBottom } = useStickToBottomContext();
  const scrollAnchor = useMemo<TimelineScrollAnchorHandle>(() => {
    const captureTurnAnchor = (): TimelineScrollAnchor | null => {
      const scroller = scrollRef.current;
      const content = contentRef.current;
      if (!scroller || !content) return null;
      if (isAtBottom) return { historyScopeKey, atBottom: true };
      const scrollerRect = scroller.getBoundingClientRect();
      for (const node of content.querySelectorAll<HTMLElement>("[data-turn-id]")) {
        const rect = node.getBoundingClientRect();
        if (rect.bottom <= scrollerRect.top) continue;
        const turnKey = node.dataset.turnId;
        if (!turnKey) continue;
        return { historyScopeKey, atBottom: false, turnKey, offsetTop: rect.top - scrollerRect.top };
      }
      return { historyScopeKey, atBottom: false };
    };
    const restoreTurnAnchor = (anchor: TimelineScrollAnchor | null) => {
      if (!anchor || anchor.historyScopeKey !== historyScopeKey) return;
      if (anchor.atBottom) {
        void scrollToBottom("instant");
        return;
      }
      const scroller = scrollRef.current;
      const content = contentRef.current;
      if (!scroller || !content || !anchor.turnKey) return;
      const node = Array.from(content.querySelectorAll<HTMLElement>("[data-turn-id]")).find(
        (element) => element.dataset.turnId === anchor.turnKey,
      );
      if (!node) return;
      const delta = node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - (anchor.offsetTop ?? 0);
      scroller.scrollTop += delta;
    };
    return {
      isAtBottom: () => isAtBottom,
      scrollToBottom: (behavior) => {
        void scrollToBottom(behavior);
      },
      captureTurnAnchor,
      restoreTurnAnchor,
    };
  }, [contentRef, historyScopeKey, isAtBottom, scrollRef, scrollToBottom]);
  const renderDefault = useCallback(() => classicBody, [classicBody]);
  const renderProps = useMemo<ChatBodyRenderProps>(
    () => ({
      entries,
      sessionState,
      isLoading,
      sessionId,
      emptyTitle,
      emptyDescription,
      hasEarlierHistory,
      earlierMessageCount,
      historyLoading,
      onLoadEarlierHistory,
      scrollAnchor,
      onQuote,
      onOpenWorkspaceFile,
      renderDefault,
    }),
    [
      entries,
      sessionState,
      isLoading,
      sessionId,
      emptyTitle,
      emptyDescription,
      hasEarlierHistory,
      earlierMessageCount,
      historyLoading,
      onLoadEarlierHistory,
      scrollAnchor,
      onQuote,
      onOpenWorkspaceFile,
      renderDefault,
    ],
  );

  return (
    <ConversationContent
      // 源 `.chat-conversation-content` 的声明；`sm:` 级重复是为了压过 `ConversationContent`
      // 自带的 `sm:py-12`（变体工具类在样式表里晚于基础工具类，仅写基础 `pt/pb` 会被它顶掉）。
      className="min-h-full max-w-200 gap-0 pt-7.5 pb-2 sm:pt-7.5 sm:pb-2"
      data-slot="chat-conversation-content"
    >
      {bodyRenderer ? (
        <ChatBodyErrorBoundary key={historyScopeKey} renderer={bodyRenderer} fallback={classicBody}>
          <ChatBodyRendererCall renderer={bodyRenderer} props={renderProps} />
        </ChatBodyErrorBoundary>
      ) : (
        classicBody
      )}
      <ConversationScrollButtons hasUserMessages={hasUserMessages} />
    </ConversationContent>
  );
}

function ChatBodyRendererCall({ renderer, props }: { renderer: ChatBodyRenderer; props: ChatBodyRenderProps }) {
  return renderer(props);
}

/** 自定义正文的局部故障边界：失败时只回退原版正文，不暴露宿主动作。 */
class ChatBodyErrorBoundary extends React.Component<
  { renderer: ChatBodyRenderer; fallback: React.ReactNode; children: React.ReactNode },
  { failed: boolean; renderer: ChatBodyRenderer }
> {
  state = { failed: false, renderer: this.props.renderer };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  static getDerivedStateFromProps(
    props: { renderer: ChatBodyRenderer },
    state: { failed: boolean; renderer: ChatBodyRenderer },
  ) {
    return props.renderer === state.renderer ? null : { renderer: props.renderer, failed: false };
  }

  componentDidCatch(error: unknown) {
    console.error("[ChatView] 正文渲染失败", error);
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
