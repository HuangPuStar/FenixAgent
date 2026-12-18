/**
 * 正文滚动锚点的纯计算：捕获当前视口锚点、解析恢复目标。
 *
 * 与 DOM 解耦成结构化输入，便于覆盖「贴底 / 命中 `data-chat-anchor` / 兜底 `scrollTop`」三条分支。
 */

import type { TimelineScrollAnchor } from "./chat-body-slot";
import { CHAT_SCROLL_ANCHOR_ATTR } from "./chat-body-slot";

/** 捕获与恢复只需要的最小滚动容器能力。 */
export interface ChatAnchorScroller {
  scrollTop: number;
  getBoundingClientRect(): { top: number };
}

/** 锚点节点只需要属性与矩形。 */
export interface ChatAnchorNode {
  getAttribute(name: string): string | null;
  getBoundingClientRect(): { top: number; bottom: number };
}

/** 锚点内容容器只需要查询能力。 */
export interface ChatAnchorContent {
  querySelectorAll(selector: string): Iterable<ChatAnchorNode>;
  querySelector(selector: string): ChatAnchorNode | null;
}

export interface CaptureChatScrollAnchorInput {
  scroller: ChatAnchorScroller;
  content: ChatAnchorContent;
  historyScopeKey: string | null;
  atBottom: boolean;
}

/**
 * 捕获滚动锚点：贴底时只记贴底；否则优先取底部越过视口顶部的第一个锚点节点；
 * 若所有锚点均在视口上方（如停在末尾超长回复中间），回退为最后一个上方锚点；
 * 没有任何锚点节点时记录当前 `scrollTop`。
 */
export function captureChatScrollAnchor({
  scroller,
  content,
  historyScopeKey,
  atBottom,
}: CaptureChatScrollAnchorInput): TimelineScrollAnchor | null {
  if (atBottom) return { historyScopeKey, atBottom: true };
  const scrollerTop = scroller.getBoundingClientRect().top;
  let lastAbove: TimelineScrollAnchor | null = null;
  for (const node of content.querySelectorAll(`[${CHAT_SCROLL_ANCHOR_ATTR}]`)) {
    const anchorKey = node.getAttribute(CHAT_SCROLL_ANCHOR_ATTR);
    if (!anchorKey) continue;
    const rect = node.getBoundingClientRect();
    // 同时保留像素位置：目标视图缺少同名锚点时仍能回到原阅读位置。
    const anchor: TimelineScrollAnchor = {
      historyScopeKey,
      atBottom: false,
      anchorKey,
      offsetTop: rect.top - scrollerTop,
      scrollTop: scroller.scrollTop,
    };
    if (rect.bottom <= scrollerTop) {
      lastAbove = anchor;
      continue;
    }
    return anchor;
  }
  return lastAbove ?? { historyScopeKey, atBottom: false, scrollTop: scroller.scrollTop };
}

/** 恢复目标：贴底交给外壳滚动；锚点算偏移；无锚点时回到记录的 `scrollTop`。 */
export type ChatScrollRestore =
  | { readonly type: "bottom" }
  | { readonly type: "offset"; readonly delta: number }
  | { readonly type: "scroll-top"; readonly top: number }
  | { readonly type: "none" };

export interface ResolveChatScrollRestoreInput {
  scroller: ChatAnchorScroller;
  content: ChatAnchorContent;
  anchor: TimelineScrollAnchor | null;
}

/** 把锚点解析成恢复动作；找不到锚点节点时退回 `scrollTop`。 */
export function resolveChatScrollRestore({
  scroller,
  content,
  anchor,
}: ResolveChatScrollRestoreInput): ChatScrollRestore {
  if (!anchor) return { type: "none" };
  if (anchor.atBottom) return { type: "bottom" };
  if (anchor.anchorKey) {
    const node = content.querySelector(`[${CHAT_SCROLL_ANCHOR_ATTR}="${escapeAnchorValue(anchor.anchorKey)}"]`);
    if (node) {
      const scrollerTop = scroller.getBoundingClientRect().top;
      return { type: "offset", delta: node.getBoundingClientRect().top - scrollerTop - (anchor.offsetTop ?? 0) };
    }
  }
  if (anchor.scrollTop != null) return { type: "scroll-top", top: anchor.scrollTop };
  return { type: "none" };
}

/** CSS 字符串不能含原始换行，十六进制转义后的空格防止吞掉紧邻的数字。 */
function escapeAnchorValue(value: string): string {
  return value.replace(/[\\"]/g, "\\$&").replace(/[\n\r\f]/g, (ch) => `\\${ch.charCodeAt(0).toString(16)} `);
}
