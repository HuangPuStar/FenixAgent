// packages/ui-components/web/__tests__/chat-body-renderer.test.tsx
// 正文替换端口的外壳契约：自定义正文替换原版、原版回退、局部故障回退与会话状态透传。

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { initializeHappyDomWindow } from "@fenix/ui-components/testing";
import { Window } from "happy-dom";
import { createInstance } from "i18next";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { initReactI18next } from "react-i18next/initReactI18next";
import type { ChatBodyRenderer, ChatBodyRenderProps } from "../chat/shell/chat-interface-types";
import type { SessionStateSnapshot, ThreadEntry } from "../chat/types";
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

  // 传入 bodyRenderer 时整段替换正文，原版正文不再渲染，滚动外壳保持同一节点。
  test("replaces the classic body and keeps the scroll shell mounted", async () => {
    let received: ChatBodyRenderProps | null = null;
    const renderer: ChatBodyRenderer = (props) => {
      received = props;
      return <div data-testid="custom-body">custom {props.entries.length}</div>;
    };

    await act(async () =>
      root.render(<ChatView entries={ENTRIES} preWindowed sessionState={SESSION} bodyRenderer={renderer} />),
    );
    expect(host.querySelector('[data-testid="custom-body"]')?.textContent).toBe("custom 1");
    expect(received?.sessionState.acpSessionId).toBe("ses-test");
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
      root.render(<ChatView entries={ENTRIES} preWindowed sessionState={SESSION} bodyRenderer={renderer} />),
    );
    expect(host.querySelector('[data-testid="custom-body"]')?.textContent).toContain("classic hello");
  });

  // 会话/投影换代必须重建正文 renderer，不能把上一代的组件状态带进新会话。
  test("remounts the custom body when the history scope changes", async () => {
    let mounts = 0;
    function StatefulBody() {
      useEffect(() => {
        mounts += 1;
      }, []);
      return <div data-testid="stateful-body">stateful</div>;
    }
    const renderer: ChatBodyRenderer = () => <StatefulBody />;

    await act(async () =>
      root.render(
        <ChatView
          entries={ENTRIES}
          preWindowed
          sessionState={SESSION}
          historyScopeKey="scope-a"
          bodyRenderer={renderer}
        />,
      ),
    );
    expect(mounts).toBe(1);
    await act(async () =>
      root.render(
        <ChatView
          entries={ENTRIES}
          preWindowed
          sessionState={SESSION}
          historyScopeKey="scope-b"
          bodyRenderer={renderer}
        />,
      ),
    );
    expect(mounts).toBe(2);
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
          bodyRenderer={renderer}
          onApplySuggestedPrompt={(prompt) => applied.push(prompt)}
        />,
      ),
    );
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="suggest"]')?.click());
    expect(applied).toEqual(["suggested"]);
  });

  // renderer 同步抛错时回退完整原版正文（含提示词导航），不把故障扩散到输入和权限面板。
  test("falls back to the classic body when the renderer throws", async () => {
    const entries: ThreadEntry[] = [
      { type: "user_message", id: "u-1", content: "first prompt" },
      { type: "user_message", id: "u-2", content: "second prompt" },
    ];
    const renderer: ChatBodyRenderer = () => {
      throw new Error("fixture failure");
    };
    const originalError = console.error;
    console.error = () => {};
    try {
      await act(async () =>
        root.render(<ChatView entries={entries} preWindowed sessionState={SESSION} bodyRenderer={renderer} />),
      );
      expect(host.textContent).toContain("second prompt");
      expect(host.querySelector(".chat-prompt-rail-anchor")).not.toBeNull();
      expect(host.querySelector("#chat-entry-u-2")).not.toBeNull();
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
        root.render(<ChatView entries={ENTRIES} preWindowed sessionState={SESSION} bodyRenderer={failing} />),
      );
      expect(host.textContent).toContain("classic hello");

      await act(async () =>
        root.render(<ChatView entries={ENTRIES} preWindowed sessionState={SESSION} bodyRenderer={working} />),
      );
      expect(host.querySelector('[data-testid="recovered-body"]')).not.toBeNull();
    } finally {
      console.error = originalError;
    }
  });
});
