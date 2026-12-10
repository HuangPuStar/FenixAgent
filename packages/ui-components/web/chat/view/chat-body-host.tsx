import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
      const scroller = scrollRef.current;
      const content = contentRef.current;
      if (!scroller || !content) return null;
      return captureChatScrollAnchor({ scroller, content, historyScopeKey, atBottom: isAtBottom });
    };
    const restoreAnchor = (anchor: TimelineScrollAnchor | null) => {
      if (!anchor || anchor.historyScopeKey !== historyScopeKey) return;
      const scroller = scrollRef.current;
      const content = contentRef.current;
      if (!scroller || !content) return;
      const target = resolveChatScrollRestore({ scroller, content, anchor });
      switch (target.type) {
        case "bottom":
          void scrollToBottom("instant");
          break;
        case "offset":
          scroller.scrollTop += target.delta;
          break;
        case "scroll-top":
          scroller.scrollTop = target.top;
          break;
        default:
          break;
      }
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

  // 最近一次滚动锚点由滚动监听维护：render 阶段不读 DOM、不写 Ref，
  // 避免并发渲染被丢弃时污染锚点状态；被动监听按帧节流，开销限定在滚动期间。
  const lastAnchorRef = useRef<TimelineScrollAnchor | null>(null);
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let frame = 0;
    const capture = () => {
      frame = 0;
      const content = contentRef.current;
      if (!content) return;
      lastAnchorRef.current = captureChatScrollAnchor({
        scroller,
        content,
        historyScopeKey,
        atBottom: isAtBottom,
      });
    };
    const schedule = () => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(capture);
    };
    capture();
    scroller.addEventListener("scroll", schedule, { passive: true });
    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", schedule);
    };
  }, [contentRef, historyScopeKey, isAtBottom, scrollRef]);

  // 切换视图（renderer 引用、renderBodyKey 或自定义/默认正文切换）提交后恢复最近锚点；
  // 会话换代不跨 scope 恢复。renderer 与 key 分别比较：相同 key 不能掩盖 renderer 替换。
  const previousBodyStateRef = useRef<{
    renderer: ChatBodyRenderer | null;
    renderBodyKey?: string;
    customActive: boolean;
    scope: string | null;
  } | null>(null);
  useLayoutEffect(() => {
    const previous = previousBodyStateRef.current;
    previousBodyStateRef.current = {
      renderer: renderBody ?? null,
      renderBodyKey,
      customActive,
      scope: historyScopeKey,
    };
    if (!previous || previous.scope !== historyScopeKey) return;
    const bodyChanged =
      previous.renderer !== (renderBody ?? null) ||
      previous.renderBodyKey !== renderBodyKey ||
      previous.customActive !== customActive;
    if (!bodyChanged) return;
    const anchor = lastAnchorRef.current;
    if (anchor) scrollAnchor.restoreAnchor(anchor);
  }, [customActive, historyScopeKey, renderBody, renderBodyKey, scrollAnchor]);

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
            ? "min-h-full w-full min-w-0 max-w-none gap-0 p-0 sm:p-0"
            : "min-h-full max-w-200 gap-0 pt-7.5 pb-2 sm:pt-7.5 sm:pb-2"
        }
        data-slot="chat-conversation-content"
      >
        {renderBody && customActive ? (
          <ChatBodyErrorBoundary
            key={`${historyScopeKey ?? "none"}:${renderBodyKey ?? "default"}`}
            historyScopeKey={historyScopeKey}
            // 边界先渲染一帧原版正文承接故障，随后宿主 setFailure 接管并重挂载同一原版正文；视觉不闪。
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
    // 只记录非敏感诊断码与换代键；React 19 默认仍会把被边界捕获的错误输出到控制台，
    // 其 message 可能包含渲染入参片段，这里不重复输出原始错误。
    console.error("chat_body_renderer_error", { historyScopeKey: this.props.historyScopeKey });
    this.props.onError();
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
