// packages/ui-components/web/__tests__/chat-scroll-anchor.test.ts
// 正文滚动锚点的纯计算：贴底、data-chat-anchor、scrollTop 三条捕获/恢复分支。

import { describe, expect, test } from "bun:test";
import { CHAT_SCROLL_ANCHOR_ATTR } from "../chat/types";
import {
  type ChatAnchorContent,
  type ChatAnchorNode,
  type ChatAnchorScroller,
  captureChatScrollAnchor,
  resolveChatScrollRestore,
} from "../chat/view/chat-scroll-anchor";

const SCOPE = "scope-a";

/** 构造一个只带锚点属性与矩形的节点替身。 */
function anchorNode(key: string | null, top: number, bottom: number): ChatAnchorNode {
  return {
    getAttribute: (name) => (name === CHAT_SCROLL_ANCHOR_ATTR ? key : null),
    getBoundingClientRect: () => ({ top, bottom }),
  };
}

/** 构造内容容器替身；`lookup` 用于模拟按选择器命中锚点节点。 */
function contentWith(
  nodes: ChatAnchorNode[],
  lookup: (selector: string) => ChatAnchorNode | null = () => null,
): ChatAnchorContent {
  return { querySelectorAll: () => nodes, querySelector: lookup };
}

/** 构造滚动容器替身。 */
function scrollerAt(scrollTop: number, top = 0): ChatAnchorScroller {
  return { scrollTop, getBoundingClientRect: () => ({ top }) };
}

describe("正文滚动锚点", () => {
  // 贴底时只记录贴底状态，不读取任何节点。
  test("captures at-bottom without scanning anchors", () => {
    const anchor = captureChatScrollAnchor({
      scroller: scrollerAt(500, 20),
      content: contentWith([anchorNode("turn-1", 40, 80)]),
      historyScopeKey: SCOPE,
      atBottom: true,
    });
    expect(anchor).toEqual({ historyScopeKey: SCOPE, atBottom: true });
  });

  // 未贴底时取底部越过视口顶部的第一个锚点，并同时记录偏移与像素位置。
  test("captures the first anchor crossing the viewport top", () => {
    const anchor = captureChatScrollAnchor({
      scroller: scrollerAt(500, 20),
      content: contentWith([anchorNode("turn-0", -40, 10), anchorNode("turn-1", 50, 90)]),
      historyScopeKey: SCOPE,
      atBottom: false,
    });
    expect(anchor).toEqual({
      historyScopeKey: SCOPE,
      atBottom: false,
      anchorKey: "turn-1",
      offsetTop: 30,
      scrollTop: 500,
    });
  });

  // 所有锚点都在视口上方（如停在最后一条超长助手回复中间）时，保留最后一个上方锚点而非退化为纯 scrollTop。
  test("falls back to the last anchor above the viewport when reading inside a long trailing reply", () => {
    const anchor = captureChatScrollAnchor({
      scroller: scrollerAt(900, 20),
      content: contentWith([anchorNode("turn-0", -600, -560), anchorNode("turn-1", -240, -180)]),
      historyScopeKey: SCOPE,
      atBottom: false,
    });
    expect(anchor).toEqual({
      historyScopeKey: SCOPE,
      atBottom: false,
      anchorKey: "turn-1",
      offsetTop: -260,
      scrollTop: 900,
    });
  });

  // 没有任何锚点节点时回退到 scrollTop，保证切换后至少不被拉回顶部。
  test("falls back to scrollTop when no anchor node exists", () => {
    const anchor = captureChatScrollAnchor({
      scroller: scrollerAt(321, 20),
      content: contentWith([]),
      historyScopeKey: SCOPE,
      atBottom: false,
    });
    expect(anchor).toEqual({ historyScopeKey: SCOPE, atBottom: false, scrollTop: 321 });
  });

  // 贴底锚点恢复为外壳滚动到底部。
  test("resolves at-bottom restore", () => {
    const target = resolveChatScrollRestore({
      scroller: scrollerAt(0),
      content: contentWith([]),
      anchor: { historyScopeKey: SCOPE, atBottom: true },
    });
    expect(target).toEqual({ type: "bottom" });
  });

  // 命中锚点节点时按 offsetTop 计算相对位移，并对锚点值做属性选择器转义。
  test("resolves anchor offset with escaped attribute selector", () => {
    const node = anchorNode('turn"2', 120, 160);
    let receivedSelector = "";
    const target = resolveChatScrollRestore({
      scroller: scrollerAt(400, 20),
      content: contentWith([], (selector) => {
        receivedSelector = selector;
        return node;
      }),
      anchor: { historyScopeKey: SCOPE, atBottom: false, anchorKey: 'turn"2', offsetTop: 30 },
    });
    expect(receivedSelector).toBe(`[${CHAT_SCROLL_ANCHOR_ATTR}="turn\\"2"]`);
    expect(target).toEqual({ type: "offset", delta: 70 });
  });

  // 锚点节点已不存在时回退到捕获时的 scrollTop。
  test("falls back to scrollTop when the anchor node is missing", () => {
    const target = resolveChatScrollRestore({
      scroller: scrollerAt(0, 20),
      content: contentWith([]),
      anchor: { historyScopeKey: SCOPE, atBottom: false, anchorKey: "turn-9", offsetTop: 10, scrollTop: 240 },
    });
    expect(target).toEqual({ type: "scroll-top", top: 240 });
  });

  // 捕获到锚点但目标视图缺少同名节点时，必须回退到捕获时记录的像素位置。
  test("restores the captured scrollTop when the destination lacks the anchor", () => {
    const captured = captureChatScrollAnchor({
      scroller: scrollerAt(500, 20),
      content: contentWith([anchorNode("turn-1", 50, 90)]),
      historyScopeKey: SCOPE,
      atBottom: false,
    });
    expect(captured).not.toBeNull();
    const target = resolveChatScrollRestore({
      scroller: scrollerAt(0, 20),
      content: contentWith([]),
      anchor: captured,
    });
    expect(target).toEqual({ type: "scroll-top", top: 500 });
  });

  // 空锚点不产生恢复动作。
  test("ignores a null anchor", () => {
    expect(resolveChatScrollRestore({ scroller: scrollerAt(0), content: contentWith([]), anchor: null })).toEqual({
      type: "none",
    });
  });
});

// CSS 字符串转义必须同时保留换行后的十六进制数字，找不到时仍可回到像素位置。
test.each(["\n", "\r", "\f"])("含换行 %j 的锚点通过 DOM 选择器恢复", async (separator) => {
  const { Window } = await import("happy-dom");
  const win = new Window();
  try {
    const content = win.document.createElement("div");
    const row = win.document.createElement("div");
    row.setAttribute(CHAT_SCROLL_ANCHOR_ATTR, `row${separator}1a`);
    content.append(row);
    const scroller = scrollerAt(70);
    const anchor = captureChatScrollAnchor({ scroller, content, historyScopeKey: SCOPE, atBottom: false });
    expect(resolveChatScrollRestore({ scroller, content, anchor }).type).toBe("offset");
    row.remove();
    expect(resolveChatScrollRestore({ scroller, content, anchor })).toEqual({ type: "scroll-top", top: 70 });
  } finally {
    await win.happyDOM.close();
  }
});
