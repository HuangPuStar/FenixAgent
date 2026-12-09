import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { initializeHappyDomWindow } from "@fenix/ui-components/testing";
import { Window } from "happy-dom";
import { createInstance } from "i18next";
import { act, isValidElement, type ReactNode, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { useStickToBottomContext } from "use-stick-to-bottom";
import type { ComposerExternalEvent } from "../chat/composer/composer-effects";
import { ChatInterface } from "../chat/shell/ChatInterface";
import type {
  ChatInterfaceProps,
  ChatTimelineRenderContext,
  ChatTimelineRenderer,
} from "../chat/shell/chat-interface-types";
import type { SessionStateSnapshot, ThreadEntry } from "../chat/types";
import en from "../i18n/locales/en/uiComponents.json";
import { UI_COMPONENTS_NS } from "../i18n/namespace";

const win = initializeHappyDomWindow(new Window());
for (const [key, value] of Object.entries({
  window: win,
  document: win.document,
  navigator: win.navigator,
  HTMLElement: win.HTMLElement,
  Element: win.Element,
  FileReader: win.FileReader,
  ResizeObserver: win.ResizeObserver,
  MutationObserver: win.MutationObserver,
  customElements: win.customElements,
  getComputedStyle: win.getComputedStyle.bind(win),
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  IS_REACT_ACT_ENVIRONMENT: true,
}))
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });

const i18n = createInstance();
await i18n.init({
  lng: "en",
  initAsync: false,
  defaultNS: UI_COMPONENTS_NS,
  resources: { en: { [UI_COMPONENTS_NS]: en } },
});
const answer = "Answer 🐱";
const openUI =
  '\n\n```openui\nroot = Stack([Button("Interactive button", @OpenUrl("https://example.test/secret"), "secondary")])\n```';
const state: SessionStateSnapshot = {
  sessionStatus: "ready",
  status: "idle",
  loading: null,
  canCancel: false,
  acpSessionId: "ses_timeline",
  pendingQuestions: new Map(),
  structuredMessages: [
    { type: "user_message", id: "u", turnId: "t", content: "Visible question", ts: 0, seq: 0 },
    {
      type: "assistant_message",
      id: "a",
      turnId: "t",
      chunks: [{ type: "message", text: answer + openUI }],
      ts: 0,
      seq: 1,
    },
  ],
};
const fileEntry: ThreadEntry = {
  type: "tool_call",
  toolCall: { id: "tool", turnId: "t", title: "write", status: "complete", rawInput: { file_path: "user/note.txt" } },
};
const entries: ThreadEntry[] = [
  { type: "user_message", id: "u", turnId: "t", content: "Visible question" },
  { type: "assistant_message", id: "a", turnId: "t", chunks: [{ type: "message", text: answer + openUI }] },
  fileEntry,
];
const projectEntries = () => entries;
const onSendPrompt = mock(async () => {});
const nop = () => {};
let root: Root;
let container: HTMLElement;
let context: ChatTimelineRenderContext;

beforeEach(() => {
  const host = win.document.createElement("div");
  win.document.body.append(host);
  container = host as unknown as HTMLElement;
  root = createRoot(container, { onCaughtError: nop });
  onSendPrompt.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function show(props: Partial<ChatInterfaceProps> = {}) {
  root.render(
    <I18nextProvider i18n={i18n}>
      <ChatInterface
        agentId="env_timeline"
        rcsSessionId="rcs_timeline"
        historyScopeKey="epoch-1"
        sessionState={state}
        onSendPrompt={onSendPrompt}
        onCancel={nop}
        onCreateSession={() => null}
        onRespondPermission={nop}
        onRespondQuestion={nop}
        availableCommands={[]}
        availableModes={[]}
        currentModeId={null}
        onSetMode={nop}
        supportsModeSelection={false}
        supportsImages={false}
        modelName={undefined}
        projectEntries={projectEntries}
        {...props}
      />
    </I18nextProvider>,
  );
}

const renderer: ChatTimelineRenderer = (next) => {
  context = next;
  return next.turns.map((turn) => (
    <section key={turn.turnKey} data-turn-id={turn.turnKey}>
      {turn.visibleResult.text}
    </section>
  ));
};
const renderDefault: ChatTimelineRenderer = (next) => next.renderDefault();
const log = () => container.querySelector('[role="log"]');
const textarea = () => container.querySelector("textarea");
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// 无插槽走原版且没有锚点/文件探测；启用后双向切换复用原滚动节点、输入、附件和外部订阅。
test("preserves the legacy fast path and the live composer while swapping only the body", async () => {
  let emit: ((event: ComposerExternalEvent) => void) | undefined;
  const unsubscribe = mock(() => {
    emit = undefined;
  });
  const subscribeExternal: NonNullable<ChatInterfaceProps["subscribeExternal"]> = mock((listener) => {
    emit = listener;
    return unsubscribe;
  });
  const authorize = mock(async () => true);
  const stable = { subscribeExternal, authorizeTimelineFile: authorize, onOpenWorkspaceFile: nop };
  await act(async () => show(stable));
  const legacyLog = log();
  const composer = textarea();
  const content = container.querySelector('[data-slot="chat-conversation-content"]');
  expect(legacyLog?.textContent).toContain("Visible question");
  expect(legacyLog?.querySelector("[data-turn-id]")).toBeNull();
  expect(authorize).not.toHaveBeenCalled();
  await act(async () => emit?.({ type: "file-reference", file: { name: "existing.md", path: "user/existing.md" } }));
  const draft = composer?.value;
  await act(async () => show({ ...stable, renderTimeline: renderer }));
  expect(log()?.textContent).toContain(answer);
  expect(log()?.textContent).not.toContain("Visible question");
  expect(log()).toBe(legacyLog);
  expect(textarea()).toBe(composer);
  expect(textarea()?.value).toBe(draft);
  expect(container.querySelector('[data-slot="chat-conversation-content"]')).toBe(content);
  expect(subscribeExternal).toHaveBeenCalledTimes(1);
  expect(unsubscribe).not.toHaveBeenCalled();
  const key = context.turns[0]?.turnKey;
  await act(async () => show({ ...stable, renderTimeline: renderDefault }));
  expect(log()?.textContent).toContain("Visible question");
  expect(log()?.querySelector("[data-turn-id]")?.getAttribute("data-turn-id")).toBe(key);
  expect(log()).toBe(legacyLog);
  expect(textarea()?.value).toBe(draft);
  expect(onSendPrompt).not.toHaveBeenCalled();
});

// 合法选区仅进入 CE 的引用草稿，建议仅填草稿；伪造结果、越界和旧作用域都不能执行。
test("validates visible-result capability, quote ranges and readonly draft permissions", async () => {
  await act(async () => show({ renderTimeline: renderer }));
  const prior = context;
  const turn = prior.turns[0]!;
  expect(prior.renderVisibleResult({ text: turn.visibleResult.text })).toBeNull();
  const node = prior.renderVisibleResult(turn.visibleResult);
  expect(isValidElement(node)).toBe(true);
  if (isValidElement(node)) expect(JSON.stringify(node.props)).not.toContain("OpenUrl");
  act(() => prior.actions.quoteVisibleText?.(turn.turnKey, { start: 0, end: 100 }));
  expect(container.textContent).not.toContain("Answer 100");
  act(() => prior.actions.quoteVisibleText?.(turn.turnKey, { start: 0, end: 6 }));
  expect(container.textContent).toContain("Answer");
  act(() => prior.actions.applySuggestedPrompt?.("draft only"));
  expect(textarea()?.value).toBe("draft only");
  expect(onSendPrompt).not.toHaveBeenCalled();
  await act(async () => show({ renderTimeline: renderer, readonly: true, historyScopeKey: "epoch-2" }));
  expect(context.actions.applySuggestedPrompt).toBeUndefined();
  expect(context.actions.quoteVisibleText).toBeUndefined();
  expect(context.renderVisibleResult(turn.visibleResult)).toBeNull();
  await act(async () => show({ renderTimeline: renderer, historyScopeKey: "epoch-3" }));
  act(() => prior.actions.applySuggestedPrompt?.("stale callback"));
  expect(textarea()?.value).not.toBe("stale callback");
});

// 文件只在 CE 探测通过后发放，打开时重验；撤权与过期回调不打开路径。
test("issues scoped file IDs and checks authorization again before opening", async () => {
  let allowed = false;
  const authorize = mock(async () => allowed);
  const open = mock((_env: string, _path: string) => {});
  const props = { renderTimeline: renderer, onOpenWorkspaceFile: open };
  await act(async () => show({ ...props, authorizeTimelineFile: authorize }));
  expect(context.turns[0]?.changedFiles).toEqual([]);
  expect(context.actions.openWorkspaceFile).toBeUndefined();
  allowed = true;
  await act(async () => show({ ...props, authorizeTimelineFile: authorize, historyScopeKey: "epoch-grant" }));
  const granted = context;
  const file = granted.turns[0]?.changedFiles[0];
  if (!file) throw new Error("file was not issued");
  expect(file.label).toBe("note.txt");
  expect(JSON.stringify(file)).not.toContain("user/");
  await act(async () => granted.actions.openWorkspaceFile?.("user/note.txt"));
  expect(open).not.toHaveBeenCalled();
  await act(async () => granted.actions.openWorkspaceFile?.(file.fileId));
  expect(open).toHaveBeenCalledWith("env_timeline", "user/note.txt");
  open.mockClear();
  allowed = false;
  await act(async () => granted.actions.openWorkspaceFile?.(file.fileId));
  expect(open).not.toHaveBeenCalled();
  await act(async () => show({ ...props, authorizeTimelineFile: authorize, historyScopeKey: "epoch-denied" }));
  allowed = true;
  await act(async () => granted.actions.openWorkspaceFile?.(file.fileId));
  expect(open).not.toHaveBeenCalled();
});

// 同步 renderer 失败局部回退，保留原壳；已签发的富文本不会在下一作用域复活。
test("isolates a synchronous renderer error and retires previously issued nodes", async () => {
  let old: ReactNode;
  await act(async () =>
    show({
      renderTimeline: (next) => {
        context = next;
        old = next.renderVisibleResult(next.turns[0]!.visibleResult);
        return "retained slot";
      },
    }),
  );
  const before = log();
  const composer = textarea();
  const error = spyOn(console, "error").mockImplementation(nop);
  try {
    await act(async () =>
      show({
        renderTimeline: () => {
          throw new Error("secret-exception");
        },
      }),
    );
    expect(log()).toBe(before);
    expect(textarea()).toBe(composer);
    expect(log()?.textContent).toContain("Visible question");
    expect(error).toHaveBeenCalledWith("Chat timeline renderer: render-failed");
    expect(JSON.stringify(error.mock.calls)).not.toContain("secret-exception");
    await act(async () => show({ renderTimeline: () => old, historyScopeKey: "next" }));
    expect(log()?.textContent).not.toContain(answer);
  } finally {
    error.mockRestore();
  }
});

function ScrollProbe({
  context: current,
  rows,
}: {
  context: ChatTimelineRenderContext;
  rows: Array<[string, number]>;
}) {
  const { scrollRef, stopScroll } = useStickToBottomContext();
  return (
    <>
      <button type="button" data-scroll-probe onClick={stopScroll}>
        Break follow
      </button>
      {rows.map(([id, top]) => (
        <div
          key={id}
          data-turn-id={JSON.stringify([current.historyScopeKey, "turn", id])}
          ref={(node) => {
            if (!node) return;
            node.getBoundingClientRect = () => {
              const y = top - (scrollRef.current?.scrollTop ?? 0);
              return win.DOMRect.fromRect({ y, height: 80, width: 400 }) as unknown as DOMRect;
            };
          }}
        >
          {id}
        </div>
      ))}
    </>
  );
}

// 从缺锚点的视图按同窗口近邻恢复，延迟布局可复核；用户滚动及旧作用域停止恢复。
test("restores nearby anchors, corrects delayed layout and cancels stale corrections", async () => {
  const renderRows =
    (rows: Array<[string, number]>): ChatTimelineRenderer =>
    (next) => {
      context = next;
      return <ScrollProbe context={next} rows={rows} />;
    };
  await act(async () =>
    show({
      renderTimeline: renderRows([
        ["a", 100],
        ["b", 210],
        ["c", 300],
      ]),
    }),
  );
  const scroll = container.querySelector('[data-slot="chat-conversation-content"]')?.parentElement;
  if (!scroll) throw new Error("missing scroll viewport");
  Object.defineProperties(scroll, { scrollHeight: { value: 1200 }, clientHeight: { value: 100 } });
  scroll.getBoundingClientRect = () => win.DOMRect.fromRect({ y: 0, height: 100, width: 400 }) as unknown as DOMRect;
  act(() => (container.querySelector("[data-scroll-probe]") as HTMLButtonElement).click());
  scroll.scrollTop = 120;
  const old = context.scrollAnchor;
  const oldAnchor = old.captureTurnAnchor();
  expect(oldAnchor?.turnKey).toContain('"a"');
  await act(async () =>
    show({
      renderTimeline: renderRows([
        ["b", 290],
        ["c", 470],
      ]),
    }),
  );
  expect(scroll.scrollTop).toBe(200);
  const neighbor = log()?.querySelector<HTMLElement>("[data-turn-id]");
  if (!neighbor) throw new Error("missing neighboring anchor");
  neighbor.getBoundingClientRect = () =>
    win.DOMRect.fromRect({ y: 350 - scroll.scrollTop, height: 80 }) as unknown as DOMRect;
  await act(async () => later(45));
  expect(scroll.scrollTop).toBe(260);
  scroll.dispatchEvent(new win.Event("wheel") as unknown as Event);
  scroll.scrollTop = 275;
  await act(async () => later(115));
  expect(scroll.scrollTop).toBe(275);
  await act(async () => show({ renderTimeline: renderRows([["b", 500]]), historyScopeKey: "new-scroll-scope" }));
  scroll.scrollTop = 305;
  old.restoreTurnAnchor(oldAnchor);
  await act(async () => later(45));
  expect(scroll.scrollTop).toBe(305);
});

// 富文本展开可看卡片但禁用 open_url；已授权原版仍沿 CE 原门控打开外链。
test("keeps OpenUI actions readonly in expansion but live in the authorized original", async () => {
  const findButton = () =>
    Array.from(container.querySelectorAll("button")).find((node) => node.textContent?.includes("Interactive button"));
  const waitForButton = async () => {
    for (let attempt = 0; attempt < 20 && !findButton(); attempt += 1) await act(async () => later(25));
    const button = findButton();
    if (!button) throw new Error("OpenUI button did not render");
    return button;
  };
  const open = spyOn(win, "open").mockImplementation(() => null);
  try {
    await act(async () =>
      show({ renderTimeline: (current) => current.renderVisibleResult(current.turns[0]!.visibleResult) }),
    );
    const readonly = await waitForButton();
    expect(readonly.disabled).toBe(true);
    act(() => readonly.click());
    expect(open).not.toHaveBeenCalled();
    await act(async () => show({ renderTimeline: renderDefault }));
    const classic = await waitForButton();
    expect(classic.disabled).toBe(false);
    act(() => classic.click());
    expect(open).toHaveBeenCalledWith("https://example.test/secret", "_blank", "noopener,noreferrer");
    expect(onSendPrompt).not.toHaveBeenCalled();
  } finally {
    open.mockRestore();
  }
});

// 同一会话复验拒绝后应撤回原授权文件。
test("denied recheck withdraws the mounted renderer's file grant", async () => {
  let allowed = true;
  const authorize = mock(async () => allowed);
  const open = mock((_env: string, _path: string) => {});
  await act(async () =>
    show({ renderTimeline: renderer, authorizeTimelineFile: authorize, onOpenWorkspaceFile: open }),
  );
  const fileId = context.turns[0]!.changedFiles[0]!.fileId;
  allowed = false;
  await act(async () => context.actions.openWorkspaceFile?.(fileId));
  expect(open).toHaveBeenCalledTimes(0);
  expect(authorize).toHaveBeenCalledTimes(2);
  expect(context.turns[0]!.changedFiles).toEqual([]);
});

// 同一渲染器故障回退后，旧回调不能修改原版草稿。
test("same-renderer fallback closes its previous publication", async () => {
  let shouldThrow = false;
  const stable: ChatTimelineRenderer = (next) => {
    if (shouldThrow) throw new Error("fixture failure");
    return renderer(next);
  };
  await act(async () => show({ renderTimeline: stable }));
  const issued = context;
  shouldThrow = true;
  const error = spyOn(console, "error").mockImplementation(nop);
  try {
    await act(async () => show({ renderTimeline: stable, connectionState: "connected" }));
    expect(log()?.textContent).toContain("Visible question");
    act(() => issued.actions.applySuggestedPrompt?.("draft should be revoked"));
    expect(textarea()?.value).not.toBe("draft should be revoked");
  } finally {
    error.mockRestore();
  }
});

// 无关的流式文本变化不得撤销仍有授权的文件打开。
test("a same-scope streamed token must not cancel authorized file opening", async () => {
  let pending: ((value: boolean) => void) | undefined;
  let recheckSignal: AbortSignal | undefined;
  let requests = 0;
  const authorize = mock(async (_env: string, _relativePath: string, signal: AbortSignal) => {
    if (++requests === 1) return true;
    recheckSignal = signal;
    return new Promise<boolean>((resolve) => {
      pending = resolve;
    });
  });
  const open = mock((_env: string, _relativePath: string) => {});
  const props = { renderTimeline: renderer, authorizeTimelineFile: authorize, onOpenWorkspaceFile: open };
  await act(async () => show(props));
  const fileId = context.turns[0]!.changedFiles[0]!.fileId;
  act(() => context.actions.openWorkspaceFile?.(fileId));
  expect(recheckSignal?.aborted).toBe(false);
  await act(async () =>
    show({
      ...props,
      sessionState: { ...state, loading: { kind: "thinking", since: 2 } },
      projectEntries: () => [
        entries[0]!,
        { type: "assistant_message", id: "a", turnId: "t", chunks: [{ type: "message", text: "one more token" }] },
        fileEntry,
      ],
    }),
  );
  expect(context.turns[0]!.changedFiles[0]!.fileId).toBe(fileId);
  await act(async () => {
    pending?.(true);
  });
  expect(open).toHaveBeenCalledWith("env_timeline", "user/note.txt");
});

// 真实挂载槽从 CE 分页的后沿证明中读取 partialAfter，而不是宿主自己猜。
test("publishes a proved right boundary through ChatInterface", async () => {
  await act(async () => show({ renderTimeline: renderer, hasLaterHistory: true, partialAfterTurnIds: ["t"] }));
  expect(context.turns[0]?.partialAfter).toBe(true);
  expect(context.turns[0]?.presentation.completeness).toBe("partial");
  await act(async () => show({ renderTimeline: renderer, hasLaterHistory: false, partialAfterTurnIds: ["t"] }));
  expect(context.turns[0]?.partialAfter).toBeUndefined();
});

// React 提交故障 fallback 前，旧子树的 layout cleanup 也不能写入草稿。
test("fallback rejects action from retiring child layout cleanup", async () => {
  let shouldThrow = false;
  function Body({ previous }: { previous: ChatTimelineRenderContext }) {
    useLayoutEffect(
      () => () => {
        previous.actions.applySuggestedPrompt?.("fixture layout cleanup draft");
      },
      [previous],
    );
    return <p>custom</p>;
  }
  const stable: ChatTimelineRenderer = (next) => {
    if (shouldThrow) throw new Error("fixture render failure");
    return <Body previous={next} />;
  };
  await act(async () => show({ renderTimeline: stable }));
  expect(textarea()?.value).toBe("");
  shouldThrow = true;
  const error = spyOn(console, "error").mockImplementation(nop);
  try {
    await act(async () => show({ renderTimeline: stable, connectionState: "connected" }));
    expect(log()?.textContent).toContain("Visible question");
    expect(textarea()?.value).not.toBe("fixture layout cleanup draft");
  } finally {
    error.mockRestore();
  }
});
