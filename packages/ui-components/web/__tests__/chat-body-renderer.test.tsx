// packages/ui-components/web/__tests__/chat-body-renderer.test.tsx
// 正文替换端口的外壳契约：自定义正文替换原版、原版回退、局部故障回退与会话状态透传。

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { initializeHappyDomWindow } from "@fenix/ui-components/testing";
import { Window } from "happy-dom";
import { createInstance } from "i18next";
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { initReactI18next } from "react-i18next/initReactI18next";
import type { ChatRenderItem } from "../chat/lib/chat-render-layout";
import type { ChatBodyRenderer, ChatBodyRenderProps, SessionStateSnapshot, ThreadEntry } from "../chat/types";
import { ChatView } from "../chat/view/ChatView";
import { ChatRenderItemView } from "../chat/view/chat-render-item-view";
import en from "../i18n/locales/en/uiComponents.json";
import { UI_COMPONENTS_NS } from "../i18n/namespace";

const window = initializeHappyDomWindow(new Window());
/* biome-ignore lint/suspicious/noExplicitAny: 测试环境需要把 happy-dom 的 DOM 注入全局 */
(globalThis as any).window = window;
/* biome-ignore lint/suspicious/noExplicitAny: 同上 */
(globalThis as any).document = window.document;
/* biome-ignore lint/suspicious/noExplicitAny: 同上 */
(globalThis as any).navigator = window.navigator;
/* biome-ignore lint/suspicious/noExplicitAny: 同上 */
(globalThis as any).HTMLElement = window.HTMLElement;
/* biome-ignore lint/suspicious/noExplicitAny: 同上 */
(globalThis as any).customElements = window.customElements;
/* biome-ignore lint/suspicious/noExplicitAny: 同上（use-stick-to-bottom 需要 ResizeObserver） */
(globalThis as any).ResizeObserver = window.ResizeObserver;
/* biome-ignore lint/suspicious/noExplicitAny: 同上（use-stick-to-bottom 读取布局样式） */
(globalThis as any).getComputedStyle = window.getComputedStyle.bind(window);
/* biome-ignore lint/suspicious/noExplicitAny: 同上（use-stick-to-bottom 通过全局 rAF 调度滚动恢复） */
(globalThis as any).requestAnimationFrame = window.requestAnimationFrame.bind(window);
/* biome-ignore lint/suspicious/noExplicitAny: 同上 */
(globalThis as any).cancelAnimationFrame = window.cancelAnimationFrame.bind(window);
/* biome-ignore lint/suspicious/noExplicitAny: React 19 的 act 环境标记 */
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const i18n = createInstance();
void i18n.use(initReactI18next).init({
  lng: "en",
  fallbackLng: "en",
  ns: [UI_COMPONENTS_NS],
  defaultNS: UI_COMPONENTS_NS,
  initAsync: false,
  interpolation: { escapeValue: false },
  resources: { en: { [UI_COMPONENTS_NS]: en } },
});

const ENTRIES: ThreadEntry[] = [{ type: "user_message", id: "u-1", content: "classic hello" }];
const TWO_TURNS: ThreadEntry[] = [
  { type: "user_message", id: "u-1", content: "first prompt" },
  { type: "user_message", id: "u-2", content: "second prompt" },
];
const SESSION: SessionStateSnapshot = {
  acpSessionId: "ses-test",
  sessionStatus: "ready",
  status: "idle",
  loading: null,
  canCancel: false,
  structuredMessages: [],
  pendingQuestions: new Map(),
};

describe("ChatView 正文替换端口", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = window.document.createElement("div") as unknown as HTMLDivElement;
    window.document.body.appendChild(host as unknown as Parameters<typeof window.document.body.appendChild>[0]);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    window.document.body.replaceChildren();
  });

  // 传入 renderBody 时整段替换正文，原版正文不再渲染，滚动外壳保持同一节点；新契约字段同源透传。
  test("replaces the classic body and keeps the scroll shell mounted", async () => {
    let received: ChatBodyRenderProps | null = null;
    const submitted: string[] = [];
    const renderer: ChatBodyRenderer = (props) => {
      received = props;
      return <div data-testid="custom-body">custom {props.entries.length}</div>;
    };

    await act(async () =>
      root.render(
        <ChatView
          entries={ENTRIES}
          preWindowed
          envId="env-1"
          historyScopeKey="scope-a"
          readonly={false}
          sessionReady={true}
          onSubmitText={(text) => submitted.push(text)}
          sessionState={SESSION}
          renderBody={renderer}
        />,
      ),
    );
    expect(host.querySelector('[data-testid="custom-body"]')?.textContent).toBe("custom 1");
    expect(received?.sessionState?.acpSessionId).toBe("ses-test");
    expect(received?.historyScopeKey).toBe("scope-a");
    expect(received?.envId).toBe("env-1");
    expect(received?.readonly).toBe(false);
    expect(received?.sessionReady).toBe(true);
    await act(async () => received?.onSubmitText?.("from custom"));
    expect(submitted).toEqual(["from custom"]);
    expect(host.textContent).not.toContain("classic hello");
    const log = host.querySelector('[role="log"]');

    await act(async () => root.render(<ChatView entries={ENTRIES} preWindowed sessionState={SESSION} />));
    expect(host.querySelector('[data-testid="custom-body"]')).toBeNull();
    expect(host.textContent).toContain("classic hello");
    expect(host.querySelector('[role="log"]')).toBe(log);
  });

  // renderDefault 必须返回同一份原版正文，供自定义视图空态或部分区域复用。
  test("exposes the classic body through renderDefault", async () => {
    const renderer: ChatBodyRenderer = (props) => <div data-testid="custom-body">{props.renderDefault()}</div>;

    await act(async () =>
      root.render(<ChatView entries={ENTRIES} preWindowed sessionState={SESSION} renderBody={renderer} />),
    );
    expect(host.querySelector('[data-testid="custom-body"]')?.textContent).toContain("classic hello");
  });

  // 换代键和视图键各自决定正文身份，缺省值或分隔符不得与业务字符串碰撞。
  test.each([
    ["scope", "A", "board", "B", "board"],
    ["view", "A", "timeline", "A", "board"],
    ["missing view", "A", undefined, "A", "default"],
    ["missing scope", undefined, "board", "none", "board"],
    ["delimiter", "s:t", "v", "s", "t:v"],
  ] as const)("remounts the custom body on %s changes", async (_, scope, view, nextScope, nextView) => {
    let mounts = 0;
    const renderer: ChatBodyRenderer = () => {
      useEffect(() => {
        mounts += 1;
      }, []);
      return null;
    };
    const show = (historyScopeKey?: string, renderBodyKey?: string) =>
      act(async () =>
        root.render(
          <ChatView
            entries={ENTRIES}
            historyScopeKey={historyScopeKey}
            renderBody={renderer}
            renderBodyKey={renderBodyKey}
          />,
        ),
      );

    await show(scope, view);
    await show(nextScope, nextView);
    expect(mounts).toBe(2);
  });

  // 独立使用时仅传 sessionId 也要隔离正文状态与操作，回到同名会话不能复活第一次的回调。
  test("isolates custom body actions across A → B → A with only sessionId", async () => {
    const events: string[] = [];
    const record = (text: string) => {
      events.push(text);
    };
    const slots: ChatBodyRenderProps[] = [];
    const renderer: ChatBodyRenderer = (props) => {
      const [initial] = useState(props.sessionId);
      slots.push(props);
      return <div>{initial}</div>;
    };
    const show = async (sessionId: string) => {
      await act(async () =>
        root.render(
          <ChatView
            entries={ENTRIES}
            sessionId={sessionId}
            renderBody={renderer}
            onQuote={record}
            onApplySuggestedPrompt={record}
            onSubmitText={record}
          />,
        ),
      );
      const slot = slots.at(-1)!;
      expect(slot.historyScopeKey).toBe(sessionId);
      expect(host.textContent).toBe(sessionId);
      return slot;
    };
    const first = await show("A");
    for (const id of ["B", "A"]) {
      const current = await show(id);
      first.onQuote?.("stale quote");
      first.onApplySuggestedPrompt?.("stale prompt");
      await first.onSubmitText?.("stale submit");
      current.onQuote?.(id);
      current.onApplySuggestedPrompt?.(id);
      await current.onSubmitText?.(id);
    }
    expect(events).toEqual(["B", "B", "B", "A", "A", "A"]);
  });

  // 自定义正文必须解除原版窄栏并隐藏提示词导航；原版路径保持窄栏与导航轨。
  test("unlocks the width and hides prompt navigation for custom bodies", async () => {
    const renderer: ChatBodyRenderer = () => <div data-testid="custom-body">wide</div>;

    await act(async () =>
      root.render(<ChatView entries={TWO_TURNS} preWindowed sessionState={SESSION} renderBody={renderer} />),
    );
    const customContent = host.querySelector('[data-slot="chat-conversation-content"]');
    expect(customContent?.className).toContain("max-w-none");
    expect(customContent?.className).toContain("w-full");
    // 自定义分支必须清掉原版基类的内边距与间距，否则无法做贴边看板。
    expect(customContent?.className).toContain("gap-0");
    expect(customContent?.className).toContain("p-0");
    expect(customContent?.className).toContain("sm:p-0");
    expect(customContent?.className).not.toContain("px-4");
    expect(customContent?.className).not.toContain("py-8");
    expect(host.querySelector(".chat-prompt-rail-anchor")).toBeNull();

    await act(async () => root.render(<ChatView entries={TWO_TURNS} preWindowed sessionState={SESSION} />));
    const classicContent = host.querySelector('[data-slot="chat-conversation-content"]');
    expect(classicContent?.className).toContain("max-w-200");
    expect(host.querySelector(".chat-prompt-rail-anchor")).not.toBeNull();
    // 原版用户消息是滚动锚点（跨视图恢复依赖该属性）。
    expect(host.querySelector('[data-chat-anchor="u-2"]')).not.toBeNull();
  });

  // 相同 renderBodyKey 下更换 renderer 引用也必须重挂载，key 不能掩盖 renderer 替换。
  test("remounts when the renderer changes without changing renderBodyKey", async () => {
    let mounts = 0;
    function StatefulBody() {
      useEffect(() => {
        mounts += 1;
      }, []);
      return <div data-testid="stateful-body">stateful</div>;
    }
    const rendererA: ChatBodyRenderer = () => <StatefulBody />;
    const rendererB: ChatBodyRenderer = () => <StatefulBody />;

    await act(async () =>
      root.render(
        <ChatView entries={ENTRIES} preWindowed sessionState={SESSION} renderBody={rendererA} renderBodyKey="board" />,
      ),
    );
    expect(mounts).toBe(1);
    await act(async () =>
      root.render(
        <ChatView entries={ENTRIES} preWindowed sessionState={SESSION} renderBody={rendererB} renderBodyKey="board" />,
      ),
    );
    expect(mounts).toBe(2);
  });

  // 消息/回合根节点都带锚点：停在长助手回复中间时可用回复根节点恢复位置。
  test("restores the position at commit even before a scroll event or its animation frame", async () => {
    const First: ChatBodyRenderer = () => <div data-chat-anchor="shared">old body</div>;
    let scroller: HTMLElement;
    const rectAt = (top: number) => new window.DOMRect(0, top - scroller.scrollTop, 1, 100) as DOMRect;
    const Second: ChatBodyRenderer = () => (
      <div
        data-chat-anchor="shared"
        ref={(node) => {
          if (node) node.getBoundingClientRect = () => rectAt(1200);
        }}
      >
        new body
      </div>
    );
    await act(async () => root.render(<ChatView entries={ENTRIES} renderBody={First} historyScopeKey="scope" />));
    const content = host.querySelector<HTMLElement>("[data-slot=chat-conversation-content]")!;
    scroller = content.parentElement!;
    const oldAnchor = content.querySelector<HTMLElement>("[data-chat-anchor=shared]")!;
    Object.defineProperties(scroller, { scrollHeight: { value: 3000 }, clientHeight: { value: 240 } });
    oldAnchor.getBoundingClientRect = () => rectAt(1000);
    scroller.scrollTop = 1000;
    act(() => root.render(<ChatView entries={ENTRIES} renderBody={Second} historyScopeKey="scope" />));
    expect(content.textContent).toContain("new body");
    expect(scroller.scrollTop).toBe(1200);
  });

  test("marks message roots as scroll anchors", async () => {
    const entries: ThreadEntry[] = [
      { type: "user_message", id: "u-1", content: "question" },
      { type: "assistant_message", id: "a-1", chunks: [{ type: "message", text: "long reply" }] },
    ];
    await act(async () => root.render(<ChatView entries={entries} preWindowed sessionState={SESSION} />));
    expect(host.querySelector('[data-chat-anchor="u-1"]')).not.toBeNull();
    expect(host.querySelector('[data-chat-anchor="a-1"]')).not.toBeNull();
  });

  // 活动链内部条目会被独立滚动容器裁剪，不能作为外层滚动锚点。
  test("skips anchors for entries nested in an activity chain", async () => {
    const item: ChatRenderItem = {
      type: "entry",
      density: "activity",
      entry: { type: "assistant_message", id: "thought-1", chunks: [{ type: "thought", text: "hidden" }] },
    };
    await act(async () => root.render(<ChatRenderItemView item={item} inActivityChain isLoading={false} />));
    expect(host.querySelector("#chat-entry-thought-1")).not.toBeNull();
    expect(host.querySelector('[data-chat-anchor="thought-1"]')).toBeNull();
  });

  // 空态建议回调必须进插槽契约，自绘空态才能复用输入岛同一条写入通道。
  test("forwards the empty-state suggestion callback", async () => {
    const applied: string[] = [];
    const renderer: ChatBodyRenderer = (props) => (
      <button data-testid="suggest" onClick={() => props.onApplySuggestedPrompt?.("suggested")}>
        suggest
      </button>
    );

    await act(async () =>
      root.render(
        <ChatView
          entries={[]}
          preWindowed
          sessionState={SESSION}
          renderBody={renderer}
          onApplySuggestedPrompt={(prompt) => applied.push(prompt)}
        />,
      ),
    );
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="suggest"]')?.click());
    expect(applied).toEqual(["suggested"]);
  });

  // 两个 renderer 直接在函数体内使用不同数量的 Hooks 来回切换时不得混用 hook 顺序（createElement 隔离）。
  test("switches renderers with different hook counts without hook errors", async () => {
    const one: ChatBodyRenderer = () => {
      const [value] = useState("one");
      return <div data-testid="custom-body">{value}</div>;
    };
    const three: ChatBodyRenderer = () => {
      const [prefix] = useState("three");
      const [suffix] = useState("-hooks");
      useEffect(() => {}, []);
      return (
        <div data-testid="custom-body">
          {prefix}
          {suffix}
        </div>
      );
    };

    await act(async () =>
      root.render(<ChatView entries={ENTRIES} preWindowed sessionState={SESSION} renderBody={one} />),
    );
    expect(host.textContent).toContain("one");

    await act(async () =>
      root.render(<ChatView entries={ENTRIES} preWindowed sessionState={SESSION} renderBody={three} />),
    );
    expect(host.textContent).toContain("three-hooks");

    await act(async () =>
      root.render(<ChatView entries={ENTRIES} preWindowed sessionState={SESSION} renderBody={one} />),
    );
    expect(host.textContent).toContain("one");
  });

  // 未传 renderBody 时 sessionState 与提交回调变化不得击穿原版正文的 memo 防线。
  test("keeps the classic body memoized when sessionState or submit changes", async () => {
    // 以 entries.length 读取次数作为「ChatView 是否真正重渲染」的探针：memo 短路时不会读窗口长度。
    let entryLengthReads = 0;
    const countedEntries = new Proxy(ENTRIES, {
      get(target, property, receiver) {
        if (property === "length") entryLengthReads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    const renderAt = async (sessionState: SessionStateSnapshot, onSubmitText: () => void) => {
      await act(async () =>
        root.render(
          <ChatView entries={countedEntries} preWindowed sessionState={sessionState} onSubmitText={onSubmitText} />,
        ),
      );
    };

    await renderAt(SESSION, () => {});
    const baseline = entryLengthReads;
    expect(baseline).toBeGreaterThan(0);

    await renderAt({ ...SESSION, status: "running" }, () => {});
    await renderAt({ ...SESSION, status: "idle" }, () => {});
    expect(entryLengthReads).toBe(baseline);
  });

  // 宿主撤销或替换发送入口后，异步确认不能再调用旧入口，卸载后也不得提交。
  test("resolves the latest submit handler until the view unmounts", async () => {
    const events: string[] = [];
    const slots: ChatBodyRenderProps[] = [];
    const renderer: ChatBodyRenderer = (props) => {
      slots.push(props);
      return null;
    };
    const show = (onSubmitText?: ChatBodyRenderProps["onSubmitText"]) =>
      act(async () => root.render(<ChatView entries={ENTRIES} renderBody={renderer} onSubmitText={onSubmitText} />));

    await show(() => {
      events.push("old");
    });
    const saved = slots.at(-1)!.onSubmitText!;
    await show();
    expect(slots.at(-1)!.onSubmitText).toBeUndefined();
    await saved("disabled");
    await show((text) => {
      events.push(text);
    });
    await saved("current");
    await act(async () => root.render(null));
    await saved("unmounted");
    expect(events).toEqual(["current"]);
  });

  // 直接使用 ChatView 时也遵守提交契约：只读或会话未就绪时 onSubmitText 为空操作。
  test("guards onSubmitText for direct ChatView callers", async () => {
    let received: ChatBodyRenderProps | null = null;
    const submitted: string[] = [];
    const renderer: ChatBodyRenderer = (props) => {
      received = props;
      return <div data-testid="custom-body" />;
    };

    await act(async () =>
      root.render(
        <ChatView
          entries={ENTRIES}
          preWindowed
          sessionState={SESSION}
          renderBody={renderer}
          readonly
          onSubmitText={(text) => submitted.push(text)}
        />,
      ),
    );
    await act(async () => received?.onSubmitText?.("readonly"));
    expect(submitted).toEqual([]);

    await act(async () =>
      root.render(
        <ChatView
          entries={ENTRIES}
          preWindowed
          sessionState={SESSION}
          renderBody={renderer}
          readonly={false}
          sessionReady={false}
          onSubmitText={(text) => submitted.push(text)}
        />,
      ),
    );
    await act(async () => received?.onSubmitText?.("not-ready"));
    expect(submitted).toEqual([]);

    await act(async () =>
      root.render(
        <ChatView
          entries={ENTRIES}
          preWindowed
          sessionState={SESSION}
          renderBody={renderer}
          onSubmitText={(text) => submitted.push(text)}
        />,
      ),
    );
    await act(async () => received?.onSubmitText?.("allowed"));
    expect(submitted).toEqual(["allowed"]);
  });
});
