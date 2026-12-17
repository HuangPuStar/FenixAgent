// packages/ui-components/web/__tests__/chat-body-renderer-recovery.test.tsx
// 正文替换端口的故障与恢复：回退原版、更换 renderer 重试、故障记录清理顺序。

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { initializeHappyDomWindow } from "@fenix/ui-components/testing";
import { Window } from "happy-dom";
import { createInstance } from "i18next";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { initReactI18next } from "react-i18next/initReactI18next";
import type { ChatBodyRenderer, ChatBodyRenderProps, SessionStateSnapshot, ThreadEntry } from "../chat/types";
import { ChatView } from "../chat/view/ChatView";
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

describe("ChatView 正文替换端口故障恢复", () => {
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

  // 贴底快照在首帧即可用于渲染，换代时也不能等到提交后才可读。
  test("exposes the same bottom snapshot during render and after commit", async () => {
    const slots: ChatBodyRenderProps[] = [];
    const renderer: ChatBodyRenderer = (props) => {
      slots.push(props);
      return <div>{String(props.scrollAnchor.isAtBottom())}</div>;
    };
    for (const sessionId of ["A", "B"]) {
      await act(async () => root.render(<ChatView entries={ENTRIES} sessionId={sessionId} renderBody={renderer} />));
      expect(host.textContent).toBe(String(slots.at(-1)!.scrollAnchor.isAtBottom()));
    }
  });

  // 会话切换保留滚动容器，但旧正文不能再扩大新窗口或改变新会话的阅读位置。
  test("revokes saved history and scroll actions even after returning to the same session", async () => {
    const entries = Array.from(
      { length: 500 },
      (_, i): ThreadEntry => ({
        type: "user_message",
        id: String(i),
        content: String(i),
      }),
    );
    const slots: ChatBodyRenderProps[] = [];
    const renderer: ChatBodyRenderer = (props) => {
      slots.push(props);
      return <div>{props.entries.length}</div>;
    };
    const show = async (sessionId: string) => {
      await act(async () => root.render(<ChatView entries={entries} sessionId={sessionId} renderBody={renderer} />));
      return slots.at(-1)!;
    };
    const first = await show("A");
    const scroller = host.querySelector<HTMLElement>("[data-slot=chat-conversation-content]")!.parentElement!;
    Object.defineProperties(scroller, { scrollHeight: { value: 3000 }, clientHeight: { value: 240 } });
    for (const id of ["B", "A"]) {
      const current = await show(id);
      scroller.scrollTop = 100;
      act(() => {
        first.onLoadEarlierHistory();
        first.scrollAnchor.restoreAnchor({ historyScopeKey: "A", atBottom: false, scrollTop: 980 });
      });
      expect([slots.at(-1)!.entries.length, scroller.scrollTop]).toEqual([100, 100]);
      expect(first.scrollAnchor.captureAnchor()).toBeNull();

      act(() => {
        current.onLoadEarlierHistory();
        current.scrollAnchor.restoreAnchor({ historyScopeKey: id, atBottom: false, scrollTop: 980 });
      });
      expect([slots.at(-1)!.entries.length, scroller.scrollTop]).toEqual([400, 980]);
    }
  });

  // 同一会话内替换正文后，旧异步动作不能再操作新视图，即使切回相同的 renderer 和键。
  test.each(["key", "renderer", "default"])("revokes all saved body actions after switching %s", async (change) => {
    const slots: ChatBodyRenderProps[] = [];
    const record: ChatBodyRenderer = (props) => {
      slots.push(props);
      return null;
    };
    const other: ChatBodyRenderer = (props) => record(props);
    const calls: string[] = [];
    const log = (text: string) => {
      calls.push(text);
    };
    const show = async (renderer?: ChatBodyRenderer, key = "one") => {
      await act(async () =>
        root.render(
          <ChatView
            entries={ENTRIES}
            sessionId="same"
            renderBody={renderer}
            renderBodyKey={key}
            onSubmitText={log}
            onQuote={log}
            onApplySuggestedPrompt={log}
            onOpenWorkspaceFile={log}
            onLoadEarlierHistory={() => log("history")}
          />,
        ),
      );
    };
    await show(record);
    const first = slots.at(-1)!;
    await show(
      change === "default" ? undefined : change === "renderer" ? other : record,
      change === "key" ? "two" : "one",
    );
    await show(record);
    const invoke = (body: ChatBodyRenderProps) => {
      void body.onSubmitText?.("submit");
      body.onQuote?.("quote");
      body.onApplySuggestedPrompt?.("suggest");
      body.onOpenWorkspaceFile?.("file", "path");
      body.onLoadEarlierHistory();
    };
    invoke(first);
    expect(first.scrollAnchor.captureAnchor()).toBeNull();
    expect(calls).toEqual([]);
    invoke(slots.at(-1)!);
    expect(calls).toEqual(["submit", "quote", "suggest", "file", "history"]);
  });

  // renderer 同步抛错时回退完整原版正文（含提示词导航与滚动锚点），不把故障扩散到输入和权限面板。
  test("falls back to the classic body when the renderer throws", async () => {
    const renderer: ChatBodyRenderer = () => {
      throw new Error("fixture failure");
    };
    const originalError = console.error;
    console.error = () => {};
    try {
      await act(async () =>
        root.render(<ChatView entries={TWO_TURNS} preWindowed sessionState={SESSION} renderBody={renderer} />),
      );
      expect(host.textContent).toContain("second prompt");
      expect(host.querySelector(".chat-prompt-rail-anchor")).not.toBeNull();
      expect(host.querySelector("#chat-entry-u-2")).not.toBeNull();
      expect(host.querySelector('[data-chat-anchor="u-2"]')).not.toBeNull();
    } finally {
      console.error = originalError;
    }
  });

  // 故障后更换 renderer 引用必须重试自定义正文，验证文档承诺的恢复路径。
  test("retries the custom body when the renderer reference changes", async () => {
    const failing: ChatBodyRenderer = () => {
      throw new Error("fixture failure");
    };
    const working: ChatBodyRenderer = () => <div data-testid="recovered-body">recovered</div>;
    const originalError = console.error;
    console.error = () => {};
    try {
      await act(async () =>
        root.render(<ChatView entries={ENTRIES} preWindowed sessionState={SESSION} renderBody={failing} />),
      );
      expect(host.textContent).toContain("classic hello");

      await act(async () =>
        root.render(<ChatView entries={ENTRIES} preWindowed sessionState={SESSION} renderBody={working} />),
      );
      expect(host.querySelector('[data-testid="recovered-body"]')).not.toBeNull();
    } finally {
      console.error = originalError;
    }
  });

  // 组件内部失败卸载时立即撤销操作，原版回退仍能恢复锚点。
  test("keeps the original anchor when a mounted renderer fails internally", async () => {
    let fail: () => void = () => {};
    let scroller: HTMLElement;
    const rectAt = (top: number) => new window.DOMRect(0, top - scroller.scrollTop, 1, 100) as DOMRect;
    let saved: ChatBodyRenderProps | undefined;
    const submissions: string[] = [];
    const renderer: ChatBodyRenderer = (props) => {
      saved = props;
      const [broken, setBroken] = useState(false);
      fail = () => setBroken(true);
      if (broken) throw new Error("internal renderer failure");
      return <div data-chat-anchor="u-1">custom body</div>;
    };
    const originalError = console.error;
    console.error = () => {};
    try {
      await act(async () =>
        root.render(
          <ChatView
            entries={ENTRIES}
            renderBody={renderer}
            historyScopeKey="scope"
            onSubmitText={(text) => {
              submissions.push(text);
            }}
          />,
        ),
      );
      const content = host.querySelector<HTMLElement>("[data-slot=chat-conversation-content]")!;
      scroller = content.parentElement!;
      Object.defineProperties(scroller, { scrollHeight: { value: 3000 }, clientHeight: { value: 240 } });
      content.querySelector<HTMLElement>("[data-chat-anchor=u-1]")!.getBoundingClientRect = () => rectAt(1000);
      scroller.scrollTop = 1000;
      const query = content.querySelector.bind(content);
      content.querySelector = (selector: string) => {
        const node = query<HTMLElement>(selector);
        if (node?.textContent?.includes("classic hello")) node.getBoundingClientRect = () => rectAt(1100);
        return node;
      };
      await act(async () => fail());
      expect(content.textContent).toContain("classic hello");
      expect(scroller.scrollTop).toBe(1100);
      await saved?.onSubmitText?.("stale");
      expect(submissions).toEqual([]);
      expect(saved?.scrollAnchor.captureAnchor()).toBeNull();
    } finally {
      console.error = originalError;
    }
  });

  // A 抛错后切到同样抛错的 B，再切到正常的 C：B 的新故障记录不能被旧 A 的清理逻辑误删。
  test("preserves a newer renderer failure when clearing the old one", async () => {
    const failingA: ChatBodyRenderer = () => {
      throw new Error("failure A");
    };
    const failingB: ChatBodyRenderer = () => {
      throw new Error("failure B");
    };
    const workingC: ChatBodyRenderer = () => <div data-testid="working-c">working C</div>;
    const originalError = console.error;
    console.error = () => {};
    try {
      await act(async () =>
        root.render(
          <ChatView entries={ENTRIES} preWindowed sessionState={SESSION} renderBody={failingA} renderBodyKey="board" />,
        ),
      );
      expect(host.textContent).toContain("classic hello");

      await act(async () =>
        root.render(
          <ChatView entries={ENTRIES} preWindowed sessionState={SESSION} renderBody={failingB} renderBodyKey="board" />,
        ),
      );

      await act(async () =>
        root.render(
          <ChatView entries={ENTRIES} preWindowed sessionState={SESSION} renderBody={workingC} renderBodyKey="board" />,
        ),
      );
      expect(host.querySelector('[data-testid="working-c"]')).not.toBeNull();
    } finally {
      console.error = originalError;
    }
  });

  // 故障后切到其他渲染器（或原版）会清除旧故障记录，再切回原渲染器时必须重新尝试渲染。
  test("clears stored failure when switching away so returning to the renderer retries it", async () => {
    let shouldThrow = true;
    const flaky: ChatBodyRenderer = () => {
      if (shouldThrow) throw new Error("transient failure");
      return <div data-testid="flaky-recovered">flaky recovered</div>;
    };
    const other: ChatBodyRenderer = () => <div data-testid="other-body">other</div>;
    const originalError = console.error;
    console.error = () => {};
    try {
      await act(async () =>
        root.render(<ChatView entries={ENTRIES} preWindowed sessionState={SESSION} renderBody={flaky} />),
      );
      expect(host.textContent).toContain("classic hello");

      await act(async () =>
        root.render(<ChatView entries={ENTRIES} preWindowed sessionState={SESSION} renderBody={other} />),
      );
      expect(host.querySelector('[data-testid="other-body"]')).not.toBeNull();

      shouldThrow = false;
      await act(async () =>
        root.render(<ChatView entries={ENTRIES} preWindowed sessionState={SESSION} renderBody={flaky} />),
      );
      expect(host.querySelector('[data-testid="flaky-recovered"]')).not.toBeNull();
    } finally {
      console.error = originalError;
    }
  });
});
