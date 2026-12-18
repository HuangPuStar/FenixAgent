import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { initializeHappyDomWindow } from "@fenix/ui-components/testing";
import { Window } from "happy-dom";
import { createInstance } from "i18next";
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { initReactI18next } from "react-i18next/initReactI18next";
import { useMockChatSession } from "../chat/mocks/mock-chat-store";
import { useOpenUIAction } from "../chat/openui/action-context";
import { ChatInterface } from "../chat/shell/ChatInterface";
import type { ChatBodyRenderer, ChatBodyRenderProps } from "../chat/types";
import en from "../i18n/locales/en/uiComponents.json";
import { UI_COMPONENTS_NS } from "../i18n/namespace";

const win = initializeHappyDomWindow(new Window());
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  HTMLElement: win.HTMLElement,
  customElements: win.customElements,
  ResizeObserver: win.ResizeObserver,
  getComputedStyle: win.getComputedStyle.bind(win),
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  IS_REACT_ACT_ENVIRONMENT: true,
});
void createInstance()
  .use(initReactI18next)
  .init({
    lng: "en",
    initAsync: false,
    resources: { en: { [UI_COMPONENTS_NS]: en } },
  });

let host: HTMLDivElement;
let root: Root;
let body: ChatBodyRenderProps;
let receipt: ReturnType<typeof Promise.withResolvers<string | null>>;
let previous: ReturnType<typeof Promise.withResolvers<void>>;
const sent: string[] = [];
const payloads: string[][] = [];
const contexts: string[] = [];
const notices: string[] = [];
const copy = en.chat.components.chatInterface;
let openUI: ReturnType<typeof useOpenUIAction>;
const renderer: ChatBodyRenderer = function Renderer(props) {
  openUI = useOpenUIAction();
  body = props;
  return null;
};

interface Frame {
  id?: string;
  readonly?: boolean;
  scope?: string;
  settle?: boolean;
  restore?: boolean;
  initializing?: boolean;
  classic?: boolean;
  contextKey?: string;
  missing?: boolean;
  reject?: boolean;
  snapshotId?: string;
}

/** 在权限切换的提交阶段结束前一次发送，覆盖旧重试回调可能先于被动清理运行的窗口。 */
function Harness({
  id = "",
  readonly,
  scope = "original",
  settle,
  restore,
  initializing,
  classic,
  contextKey = "one",
  missing,
  reject,
  snapshotId,
}: Frame) {
  const mock = useMockChatSession();
  useLayoutEffect(() => {
    if (settle) previous.resolve();
    if (restore) button(copy.restoreDraft).click();
  }, [settle, restore]);
  return (
    <ChatInterface
      {...mock}
      contextKey={contextKey}
      rcsSessionId={scope}
      readonly={readonly}
      renderBody={classic ? undefined : renderer}
      chatState={{ ...mock.chatState, activeSessionId: id, permissions: [] }}
      sessionState={
        classic || missing
          ? undefined
          : {
              ...mock.sessionState,
              acpSessionId: snapshotId ?? id,
              sessionStatus: initializing ? "initializing" : "ready",
              structuredMessages: [],
              pendingQuestions: new Map(),
            }
      }
      scenePrompt="private scene"
      flushContext={() => contexts.shift() ?? null}
      onCreateSession={() => receipt.promise}
      onSendPrompt={async (blocks) => {
        payloads.push(blocks.map((block) => (block.type === "text" ? (block.text ?? "") : block.type)));
        if (reject) throw new Error("send rejected");
        const last = blocks.at(-1);
        sent.push(`${scope}/${id}/${last?.type === "text" ? last.text : ""}`);
        if (id === "A") await previous.promise;
      }}
      onCancel={mock.cancel}
      onSetMode={mock.setSessionMode}
      onRespondPermission={mock.respondPermission}
      onRespondQuestion={mock.respondQuestion}
      onNotice={({ message }) => notices.push(message)}
    />
  );
}

function show(frame: Frame = {}) {
  act(() => root.render(<Harness {...frame} />));
}

function start() {
  show();
  act(() => {
    void body.onSubmitText?.("first");
  });
}

function button(label: string) {
  const target = [...host.querySelectorAll("button")].find((item) => item.textContent === label);
  if (!target) throw new Error(`Missing button: ${label}`);
  return target;
}

beforeEach(() => {
  jest.useFakeTimers();
  contexts.push("private context");
  receipt = Promise.withResolvers<string | null>();
  previous = Promise.withResolvers<void>();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  jest.useRealTimers();
  sent.length = 0;
  payloads.length = 0;
  contexts.length = 0;
  notices.length = 0;
});

// 14 秒的回执仍然有效，投影等待不应共用创建阶段已消耗的预算。
test("回执与目标投影都很慢时仍恰好补发一次", async () => {
  start();
  act(() => jest.advanceTimersByTime(14_000));
  await act(async () => receipt.resolve("B"));
  show({ id: "other" });
  act(() => jest.advanceTimersByTime(14_000));
  expect(sent).toEqual([]);
  expect(notices).toEqual([]);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  show({ id: "B" });
  show({ id: "B" });
  act(() => jest.advanceTimersByTime(30_000));
  expect(sent).toEqual(["original/B/first"]);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

// 旧直发结束时只按新提交的权限和目标决定是否补发，恢复可写后仍能消费原消息。
test.each([
  { readonly: true },
  { initializing: true },
  { id: "C" },
  { scope: "other" },
])("在途直发结束时重新检查本次提交的状态 %j", async (change) => {
  show({ id: "A" });
  act(() => {
    void body.onSubmitText?.("previous");
  });
  start();
  await act(async () => receipt.resolve("B"));
  show({ id: "B" });
  expect(sent).toEqual(["original/A/previous"]);
  await act(async () => root.render(<Harness id="B" {...change} settle />));
  expect(sent).toEqual(["original/A/previous"]);
  show({ id: "B" });
  show({ id: "B" });
  expect(sent).toEqual("scope" in change ? ["original/A/previous"] : ["original/A/previous", "original/B/first"]);
});

// 未确认和已确认未派发的提示必须可区分；手动取回不覆盖新草稿，不暴露隐藏上下文。
test.each(["空回执", "回执超时", "投影超时"])("%s后仅归还用户原文并停止自动补发", async (scenario) => {
  start();
  if (scenario !== "回执超时") await act(async () => receipt.resolve(scenario === "空回执" ? null : "B"));
  show({ readonly: true });
  act(() => jest.advanceTimersByTime(20_000));
  expect(host.textContent).toContain(scenario === "投影超时" ? copy.createdNotSent : copy.creationUnconfirmed);
  expect(button(copy.restoreDraft).disabled).toBe(true);
  if (scenario === "回执超时") await act(async () => receipt.resolve("B"));
  show({ id: "B" });
  act(() => body.onApplySuggestedPrompt?.("existing"));
  act(() => button(copy.restoreDraft).click());
  expect(host.querySelector("textarea")?.value).toBe("existing\nfirst");
  expect(host.textContent).not.toContain(copy.restoreDraft);
  expect(sent).toEqual([]);
});

// 已可取回的消息也属于原实例，换代后不能恢复到其他实例或再次出现。
test("实例切换撤销草稿恢复入口", async () => {
  start();
  await act(async () => receipt.resolve(null));
  expect(host.textContent).toContain(copy.restoreDraft);
  show({ scope: "other" });
  expect(host.textContent).not.toContain(copy.restoreDraft);
  show();
  expect(host.textContent).not.toContain(copy.restoreDraft);
});

// 只读解除后，取回按钮可点击的第一帧就必须有输入框接收草稿。
test("输入框重挂载当帧可取回草稿", async () => {
  start();
  await act(async () => receipt.resolve(null));
  show({ readonly: true });
  show({ restore: true });
  expect(host.querySelector("textarea")?.value).toBe("first");
  expect(host.textContent).not.toContain(copy.restoreDraft);
  expect(sent).toEqual([]);
});

// 连续失败的消息各自保留，丢弃一条不影响后一条。
test("丢弃时只移除当前提示对应的草稿", async () => {
  start();
  await act(async () => receipt.resolve(null));
  await act(async () => body.onSubmitText?.("second"));
  act(() => button(copy.discardDraft).click());
  act(() => button(copy.restoreDraft).click());
  expect(host.querySelector("textarea")?.value).toBe("second");
  expect(host.textContent).not.toContain(copy.restoreDraft);
  expect(sent).toEqual([]);
});

function sendComposer() {
  act(() => {
    const box = host.querySelector("textarea")!;
    box.focus();
    box.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as unknown as KeyboardEvent);
  });
}

// 创建回执已确认目标，上一条直发慢不能导致普通输入丢失或在途换会话时误发。
test.each(["B", "C"])("普通输入等慢直发落定后仅向回执确认的会话补发，当前为 %s", async (id) => {
  show({ id: "A" });
  act(() => {
    void body.onSubmitText?.("previous");
  });
  show();
  act(() => body.onApplySuggestedPrompt?.("normal"));
  sendComposer();
  await act(async () => receipt.resolve("B"));
  show({ id: "B" });
  act(() => jest.advanceTimersByTime(11_000));
  show({ id });
  await act(async () => previous.resolve());
  if (id === "C") {
    expect(sent).toEqual(["original/A/previous"]);
    expect(host.textContent).toContain(copy.returnToRetry);
    show({ id: "B" });
    expect(sent).toEqual(["original/A/previous"]);
    await act(async () => button(copy.retrySend).click());
  }
  show({ id: "B" });
  show({ id: "B" });
  expect(sent).toEqual(["original/A/previous", "original/B/normal"]);
  expect(notices).toEqual([]);
});

// 超时不能解除回执归属；已取回后再离开，正文也不能跟随复用的输入框进入其他会话。
test("已确认的草稿只在目标 ACP 会话取回和重提", async () => {
  start();
  await act(async () => receipt.resolve("B"));
  act(() => jest.advanceTimersByTime(20_000));
  expect(button(copy.restoreDraft).disabled).toBe(true);
  show({ id: "C" });
  expect(host.textContent).not.toContain(copy.restoreDraft);
  show({ id: "B" });
  act(() => button(copy.restoreDraft).click());
  expect(host.querySelector("textarea")?.value).toBe("first");
  show({ id: "C" });
  expect(host.querySelector("textarea")?.value).toBe("");
  sendComposer();
  expect(sent).toEqual([]);
  show({ id: "B" });
  act(() => button(copy.restoreDraft).click());
  sendComposer();
  expect(sent).toEqual(["original/B/first"]);
  expect(payloads).toEqual([["private context", "private scene", "first"]]);
});

// 另一会话的恢复项不应挡住当前会话可取回的内容。
test("多条超时草稿按会话筛选，逐条恢复对应上下文", async () => {
  start();
  await act(async () => receipt.resolve("B"));
  act(() => jest.advanceTimersByTime(20_000));
  receipt = Promise.withResolvers<string | null>();
  contexts.push("next context");
  act(() => {
    void body.onSubmitText?.("second");
  });
  await act(async () => receipt.resolve("C"));
  act(() => jest.advanceTimersByTime(20_000));
  for (const id of ["C", "B"]) {
    show({ id });
    act(() => button(copy.restoreDraft).click());
    await act(async () => sendComposer());
  }
  expect(payloads).toEqual([
    ["next context", "second"],
    ["private context", "private scene", "first"],
  ]);
});

// 重试再次失败时仍保留隐藏块，期间其他提交不能取走它们，也不能把它们暴露在输入框。
test("取回后重复创建失败，直到输入框重提才注入一次隐藏上下文", async () => {
  start();
  await act(async () => receipt.resolve(null));
  expect(contexts).toEqual([]);
  act(() => button(copy.restoreDraft).click());
  await act(async () => sendComposer());
  act(() => button(copy.restoreDraft).click());
  show({ id: "B" });
  await act(async () => body.onSubmitText?.("unrelated"));
  expect(host.querySelector("textarea")?.value).toBe("first");
  contexts.push("fresh context");
  await act(async () => sendComposer());
  await act(async () => body.onSubmitText?.("after"));
  expect(payloads).toEqual([["unrelated"], ["fresh context", "private context", "private scene", "first"], ["after"]]);
});

// 用户主动丢弃后，后续输入不得携带该草稿消耗的私有上下文。
test("丢弃草稿同时释放已保留的隐藏块", async () => {
  start();
  await act(async () => receipt.resolve(null));
  act(() => button(copy.discardDraft).click());
  show({ id: "B" });
  act(() => body.onApplySuggestedPrompt?.("new"));
  sendComposer();
  expect(payloads).toEqual([["new"]]);
});

// 建议提示词替换正文时，要退回原草稿，不能让替换内容继承私有数据。
test("外部替换输入不会消费取回草稿的隐藏上下文", async () => {
  start();
  await act(async () => receipt.resolve(null));
  show({ id: "B" });
  act(() => button(copy.restoreDraft).click());
  act(() => body.onApplySuggestedPrompt?.("another"));
  await act(async () => sendComposer());
  act(() => button(copy.restoreDraft).click());
  sendComposer();
  expect(payloads).toEqual([["another"], ["private context", "private scene", "first"]]);
});

// 已就绪的 OpenUI 动作不能占住下一次懒创建的机会，原版宿主也允许仅提供活跃会话。
test("慢直发期间两次懒创建的消息分别等自己的目标就绪", async () => {
  show({ id: "A" });
  act(() => {
    void body.onSubmitText?.("previous");
  });
  show();
  act(() => openUI?.send({ type: "continue_conversation", params: {}, humanFriendlyMessage: "openui" }));
  show({ id: "other" });
  expect(sent).toEqual(["original/A/previous"]);
  await act(async () => receipt.resolve("B"));
  show({ id: "B" });
  receipt = Promise.withResolvers<string | null>();
  show();
  act(() => body.onApplySuggestedPrompt?.("normal"));
  sendComposer();
  await act(async () => receipt.resolve("C"));
  show({ id: "C", classic: true });
  act(() => jest.advanceTimersByTime(11_000));
  await act(async () => previous.resolve());
  expect(sent).toEqual(["original/A/previous", "original/C/normal"]);
  show({ id: "B", readonly: true });
  expect(sent).toHaveLength(2);
  expect(button(copy.retrySend).disabled).toBe(true);
  show({ id: "B" });
  await act(async () => button(copy.retrySend).click());
  expect(sent).toEqual(["original/A/previous", "original/C/normal", "original/B/openui"]);
});

// 已绑定的普通消息包含一次性上下文，切换业务后必须完整保留，回原目标手动重试且只发一次。
test("跨业务切换中断普通补发，返回原业务和会话后才能重试", async () => {
  show({ id: "A" });
  act(() => {
    void body.onSubmitText?.("previous");
  });
  show();
  contexts.push("private B");
  act(() => body.onApplySuggestedPrompt?.("waiting"));
  sendComposer();
  await act(async () => receipt.resolve("B"));
  show({ id: "B" });
  show({ id: "B", contextKey: "other" });
  await act(async () => previous.resolve());
  act(() => jest.advanceTimersByTime(30_000));
  expect(host.textContent).toContain(copy.returnToRetry);
  expect(host.textContent).not.toContain(copy.retrySend);
  expect(host.textContent).not.toContain("private B");
  show({ id: "C" });
  expect(host.textContent).not.toContain(copy.retrySend);
  show({ id: "B", initializing: true });
  expect(button(copy.retrySend).disabled).toBe(true);
  show({ id: "B" });
  expect(sent).toEqual(["original/A/previous"]);
  act(() => body.onApplySuggestedPrompt?.("fresh"));
  const retry = button(copy.retrySend);
  await act(async () => {
    retry.click();
    retry.click();
  });
  expect(payloads).toEqual([
    ["private context", "private scene", "previous"],
    ["private B", "waiting"],
  ]);
  expect(host.querySelector("textarea")?.value).toBe("fresh");
  expect(host.textContent).not.toContain(copy.retrySend);
});

// 输入框原文不属于恢复项，离开时只撤回追加的文字，重复取回不重复拼接。
test.each([{ contextKey: "other" }, { id: "C" }])("离开取回目标时保留独立输入 %j", async (change) => {
  start();
  await act(async () => receipt.resolve(null));
  show({ id: "B" });
  act(() => {
    body.onApplySuggestedPrompt?.("existing\n\n");
    button(copy.restoreDraft).click();
  });
  expect(host.querySelector("textarea")?.value).toBe("existing\nfirst");
  show({ id: "B", ...change });
  expect(host.querySelector("textarea")?.value).toBe("existing\n\n");
  expect(host.textContent).not.toContain(copy.restoreDraft);
  show({ id: "B" });
  act(() => button(copy.restoreDraft).click());
  expect(host.querySelector("textarea")?.value).toBe("existing\nfirst");
  await act(async () => sendComposer());
  expect(payloads).toEqual([["private context", "private scene", "existing\nfirst"]]);
});

// 可选快照缺失只阻止正文插槽，两个真实会话 ID 不一致时仍禁止输入。
test("仅有 Chat Doc 时保留普通输入，错位快照不放行", async () => {
  show({ id: "B" });
  const old = body;
  act(() => body.onApplySuggestedPrompt?.("ordinary"));
  show({ id: "B", snapshotId: "C" });
  expect(host.querySelector("textarea")?.disabled).toBe(true);
  show({ id: "B", missing: true });
  expect(host.querySelector("textarea")?.disabled).toBe(false);
  await act(async () => old.onSubmitText?.("stale"));
  await act(async () => sendComposer());
  expect(sent).toEqual(["original/B/ordinary"]);
});

// 宿主异步拒绝重试时仍允许用户再试，不能在收到成功结果前删除唯一的完整消息。
test("手动重试被拒绝时保留内容和重试入口", async () => {
  show({ id: "A" });
  act(() => {
    void body.onSubmitText?.("previous");
  });
  show();
  contexts.push("hidden");
  act(() => body.onApplySuggestedPrompt?.("normal"));
  sendComposer();
  await act(async () => receipt.resolve("B"));
  show({ id: "B" });
  show({ id: "C" });
  show({ id: "B", reject: true });
  expect(button(copy.retrySend).disabled).toBe(true);
  await act(async () => previous.resolve());
  await act(async () => button(copy.retrySend).click());
  expect(notices).toEqual([copy.sendPromptFailed]);
  expect(button(copy.retrySend).disabled).toBe(false);
  show({ id: "B" });
  await act(async () => button(copy.retrySend).click());
  expect(sent).toEqual(["original/A/previous", "original/B/normal"]);
  expect(payloads.slice(1)).toEqual([
    ["hidden", "normal"],
    ["hidden", "normal"],
  ]);
  expect(host.textContent).not.toContain(copy.retrySend);
});
