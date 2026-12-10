/**
 * 原版正文：空态 / 消息时间线 / 加载指示器。
 *
 * 与 `ChatView` 拆开是为了两层性能隔离：本组件只接收正文展示 props（不含 `sessionState`），
 * 并保持独立 `React.memo`，使权限、提问、流式状态等会话快照更新不会击穿原版正文的渲染防线。
 */

import React, { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { UI_COMPONENTS_NS } from "../../i18n/namespace";
import { Spinner } from "../../ui/spinner";
import { buildChatRenderBlocks } from "../lib/chat-render-layout";
import type { ThreadEntry } from "../types";
import { ActivityChain } from "./ActivityChain";
import { ChatEmptyState } from "./chat-empty-state";
import { ChatRenderItemView, renderItemKey } from "./chat-render-item-view";
import { ChatLoadEarlier } from "./chat-render-window";
import type { CardEmitter } from "./internal/card-emitter";

export interface DefaultChatBodyProps {
  entries: readonly ThreadEntry[];
  isLoading: boolean;
  emptyTitle: string;
  emptyDescription: string;
  agentName?: string;
  emptyLogoSrc?: string;
  onApplySuggestedPrompt?: (prompt: string) => void;
  hasEarlierHistory: boolean;
  earlierMessageCount: number;
  historyLoading: boolean;
  onLoadEarlierHistory: () => void;
  /** 仅组件内部窗口揭示时把视口移到第一条新增历史；协议层异步批次由浏览器锚定。 */
  scrollToFirstNew: boolean;
  sessionId?: string;
  envId?: string;
  cardEmitter?: CardEmitter;
  onQuote?: (text: string, sessionId?: string) => void;
  onOpenWorkspaceFile?: (envId: string, path: string) => void;
}

/**
 * 原版正文（与插槽未启用时逐节点一致）。
 *
 * 复制自 `ChatView.tsx` 的 `renderClassicBody`；`renderDefault()` 只创建本组件元素，
 * 不在工厂函数里执行 Hooks，因此使用方可在任意条件分支中安全调用。
 */
function DefaultChatBodyView({
  entries,
  isLoading,
  emptyTitle,
  emptyDescription,
  agentName,
  emptyLogoSrc,
  onApplySuggestedPrompt,
  hasEarlierHistory,
  earlierMessageCount,
  historyLoading,
  onLoadEarlierHistory,
  scrollToFirstNew,
  sessionId,
  envId,
  cardEmitter,
  onQuote,
  onOpenWorkspaceFile,
}: DefaultChatBodyProps) {
  const { t } = useTranslation(UI_COMPONENTS_NS);
  // 将相邻的 ToolCallEntry 合并为一组；memo 化避免 isLoading 等无关 prop 变化时重复 O(N) 分组
  const renderBlocks = useMemo(() => buildChatRenderBlocks(entries), [entries]);
  // plan 由 ChatStatusPanel 展示、不进时间线；它落在末尾时不能算作活动链的末条条目，否则链会误折叠。
  const lastRenderableEntry = useMemo(() => {
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (entry.type !== "plan") return entry;
    }
    return;
  }, [entries]);
  const hasMessages = renderBlocks.length > 0;

  if (!hasMessages) {
    return isLoading && !agentName ? (
      // 会话加载中：用标准转圈加载态，不再渲染工牌卡骨架（卡片会被误读为会话内容）。
      <Spinner variant="panel" className="min-h-40" label={t("chat.components.chatView.loadingSession")} />
    ) : (
      <ChatEmptyState
        title={emptyTitle}
        description={emptyDescription}
        agentName={agentName}
        logoSrc={emptyLogoSrc}
        onApplySuggestedPrompt={onApplySuggestedPrompt}
      />
    );
  }

  return (
    <>
      {hasEarlierHistory && (
        <ChatLoadEarlier
          hiddenCount={earlierMessageCount}
          onLoadEarlier={onLoadEarlierHistory}
          loading={historyLoading}
          scrollToFirstNew={scrollToFirstNew}
        />
      )}
      {renderBlocks.map((block, blockIndex) => {
        if (block.type === "activity_chain") {
          const previousBlock = renderBlocks[blockIndex - 1];
          const followsAssistantMessage =
            previousBlock?.type === "item" &&
            previousBlock.item.type === "entry" &&
            previousBlock.item.entry.type === "assistant_message";
          return (
            <ActivityChain
              key={`activity-${renderItemKey(block.items[0], blockIndex)}`}
              items={block.items}
              isLoading={isLoading}
              lastEntry={lastRenderableEntry}
              afterMessage={followsAssistantMessage}
              sessionId={sessionId}
              envId={envId}
              cardEmitter={cardEmitter}
              onQuote={onQuote}
              onOpenWorkspaceFile={onOpenWorkspaceFile}
            />
          );
        }
        return (
          <ChatRenderItemView
            key={renderItemKey(block.item, blockIndex)}
            item={block.item}
            isLoading={isLoading && block.item.type === "entry" && block.item.entry === entries.at(-1)}
            sessionId={sessionId}
            envId={envId}
            cardEmitter={cardEmitter}
            onQuote={onQuote}
            onOpenWorkspaceFile={onOpenWorkspaceFile}
          />
        );
      })}

      {/* 加载指示器 — loading 期间一直显示，阶段文字由末条条目类型派生 */}
      {isLoading && <LoadingIndicator stage={deriveLoadingStage(entries)} />}
    </>
  );
}

/** 原版正文的 memo 比较器：只比较正文展示 props（sessionState 不进入本组件）。 */
function areDefaultChatBodyPropsEqual(
  prev: Readonly<DefaultChatBodyProps>,
  next: Readonly<DefaultChatBodyProps>,
): boolean {
  return (
    prev.entries === next.entries &&
    prev.isLoading === next.isLoading &&
    prev.emptyTitle === next.emptyTitle &&
    prev.emptyDescription === next.emptyDescription &&
    prev.agentName === next.agentName &&
    prev.emptyLogoSrc === next.emptyLogoSrc &&
    prev.onApplySuggestedPrompt === next.onApplySuggestedPrompt &&
    prev.hasEarlierHistory === next.hasEarlierHistory &&
    prev.earlierMessageCount === next.earlierMessageCount &&
    prev.historyLoading === next.historyLoading &&
    prev.onLoadEarlierHistory === next.onLoadEarlierHistory &&
    prev.scrollToFirstNew === next.scrollToFirstNew &&
    prev.sessionId === next.sessionId &&
    prev.envId === next.envId &&
    prev.cardEmitter === next.cardEmitter &&
    prev.onQuote === next.onQuote &&
    prev.onOpenWorkspaceFile === next.onOpenWorkspaceFile
  );
}

export const DefaultChatBody = React.memo(DefaultChatBodyView, areDefaultChatBodyPropsEqual);

// =============================================================================
// 加载指示器 — 阶段文字 + 流光条
// =============================================================================

/**
 * 加载阶段。只有这三步 + 兜底：能区分的阶段必须各有真实信号（见 `deriveLoadingStage`），
 * 拿不到信号的阶段不单独显示，一律并入 `working` 的通用文案。
 */
type LoadingStage = "thinking" | "generating" | "callingTool" | "working";

/**
 * 从条目派生加载阶段。信号只有两处，都是真实状态：
 * - `isLoading`：宿主 `ChatInterface` 由 `sessionState.loading != null`（Y.Doc 投影）算出。
 *   更细的 `loading.kind`（`session/bootstrap`／`session/respond`／`tool/executing`／
 *   `permission/pending`）与 `loading.label` 都停在宿主侧，没有透传进本组件，因此用不到；
 * - `entries` 末条条目的类型，即当前投影出来的最后一步。
 *
 * 据此能可靠区分三步：末条 `tool_call` → 工具刚发起或仍在跑；末条 `assistant_message` →
 * 助手正在产出（判据与 `ChatRenderItemView` 的 `isStreaming` 同源：末条 + loading）；
 * 末条 `user_message` → 本轮尚无任何产出。末条是 `plan` 或空列表时拿不到可靠信号，退回 `working`。
 */
function deriveLoadingStage(entries: readonly ThreadEntry[]): LoadingStage {
  const last = entries.at(-1);
  if (last?.type === "tool_call") return "callingTool";
  if (last?.type === "assistant_message") return "generating";
  if (last?.type === "user_message") return "thinking";
  return "working";
}

/**
 * 流式等待指示器：当前阶段文字 + 一条扫光的细条。
 *
 * 阶段切换才改文案，不随流式 token 变化——每秒多次的 state 更新在这里没有立足点，扫光也是纯 CSS 动画
 * （`./ChatView.css` 的 `.chat-loading-beam`），不进 React 渲染循环。
 */
function LoadingIndicator({ stage }: { stage: LoadingStage }) {
  const { t } = useTranslation(UI_COMPONENTS_NS);
  let label: string;
  switch (stage) {
    case "callingTool":
      label = t("chat.components.chatView.stage.callingTool");
      break;
    case "generating":
      label = t("chat.components.chatView.stage.generating");
      break;
    case "thinking":
      label = t("chat.components.chatView.stage.thinking");
      break;
    default:
      label = t("chat.components.chatView.stage.working");
  }

  return (
    /* `role="status"` + `aria-live="polite"`：与输入岛的上传／粘贴进行中提示同一口径，让读屏播报
       阶段变化；文案只在阶段切换时变，不会对每条流式 token 反复播报。 */
    <div className="pt-3" role="status" aria-live="polite">
      {/* 宽度由文案撑开（`w-fit` 收窄后，轨道的 `w-full` 即等于文字宽度），轨道高度 2px。颜色全部走 token：
          轨道 `surface-3`（中性灰）、光带 `brand-light`；裁切（`overflow-hidden`）让光带只在轨道内可见。 */}
      <div className="w-fit">
        <span className="text-xs text-text-muted">{label}</span>
        <div aria-hidden="true" className="mt-1.5 h-0.5 w-full overflow-hidden rounded-full bg-surface-3">
          <div className="chat-loading-beam h-full w-1/3 rounded-full bg-gradient-to-r from-transparent via-brand-light to-transparent" />
        </div>
      </div>
    </div>
  );
}
