// packages/ui-components/web/__tests__/chat-body-renderer.test.tsx
// 正文替换端口的外壳契约：自定义正文替换原版、原版回退、局部故障回退与会话状态透传。

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { initializeHappyDomWindow } from "@fenix/ui-components/testing";
import { Window } from "happy-dom";
import { createInstance } from "i18next";
import { act, useEffect, useState } from "react";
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
          renderBody={renderer}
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
          renderBody={renderer}
        />,
      ),
    );
    expect(mounts).toBe(2);
  });

  // 同一 renderer 函数内切换子视图时，renderBodyKey 必须重挂载自定义正文。
  test("remounts the custom body when renderBodyKey changes", async () => {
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
          renderBody={renderer}
          renderBodyKey="timeline"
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
          historyScopeKey="scope-a"
          renderBody={renderer}
          renderBodyKey="board"
        />,
      ),
    );
    expect(mounts).toBe(2);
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
