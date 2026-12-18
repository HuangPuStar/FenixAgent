import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { initializeHappyDomWindow } from "@fenix/ui-components/testing";
import { Window } from "happy-dom";
import { createInstance } from "i18next";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { initReactI18next } from "react-i18next/initReactI18next";
import type { ComposerExternalEvent } from "../chat/composer/composer-effects";
import { useMockChatSession } from "../chat/mocks/mock-chat-store";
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
let inject: (event: ComposerExternalEvent) => void;
const copy = en.chat.components.chatInterface;
const contexts: string[] = [];
const attempts: string[][] = [];
let conflict: (() => void) | undefined;
const renderer: ChatBodyRenderer = function Renderer(props) {
  body = props;
  return null;
};

interface Frame {
  id?: string;
  scope?: string;
  instance?: string;
  readonly?: boolean;
  queue?: boolean;
  withItem?: boolean;
  refuse?: boolean;
  missing?: boolean;
  snapshotId?: string;
  disconnected?: boolean;
  classic?: boolean;
}

function Harness(frame: Frame) {
  const { id = "", scope = "work", instance = "original", readonly, queue, withItem, refuse } = frame;
  const { missing, snapshotId, disconnected, classic } = frame;
  const mock = useMockChatSession();
  return (
    <ChatInterface
      {...mock}
      contextKey={scope}
      rcsSessionId={instance}
      readonly={readonly}
      connectionState={disconnected ? "disconnected" : "connected"}
      renderBody={classic ? undefined : renderer}
      chatState={{ ...mock.chatState, activeSessionId: id, permissions: [] }}
      sessionState={
        missing
          ? undefined
          : {
              ...mock.sessionState,
              acpSessionId: snapshotId ?? id,
              loading: queue ? { kind: "session/respond", since: 1 } : null,
              sessionStatus: "ready",
              structuredMessages: [],
              pendingQuestions: new Map(),
            }
      }
      subscribeExternal={(handler) => {
        inject = handler;
        return () => {};
      }}
      scenePrompt="scene"
      flushContext={() => contexts.shift() ?? null}
      supportsUserInputQueue={queue}
      userInputQueue={{
        enabled: true,
        generation: `gen-${id}`,
        revision: 1,
        activeRequestId: null,
        items: withItem ? [{ inputId: "one", content: "queued", state: "queued" }] : [],
      }}
      onEnqueueUserInput={({ expectedSessionId, content, originalDraft, onConflict }) => {
        expect(expectedSessionId).toBe(id);
        conflict = onConflict;
        attempts.push([id, originalDraft ?? "", ...content.map((b) => (b.type === "text" ? (b.text ?? "") : b.type))]);
        return !refuse;
      }}
      onDispatchUserInputs={(ids) => {
        attempts.push([id, ...ids]);
        return !refuse;
      }}
      onTakebackUserInput={(key) => {
        attempts.push([id, key]);
        return !refuse;
      }}
      onCreateSession={() => receipt.promise}
      onSendPrompt={async (blocks) => {
        attempts.push([id, ...blocks.map((b) => (b.type === "text" ? (b.text ?? "") : b.type))]);
        if (id === "slow") await previous.promise;
        return !refuse;
      }}
      onCancel={mock.cancel}
      onSetMode={mock.setSessionMode}
      onRespondPermission={mock.respondPermission}
      onRespondQuestion={mock.respondQuestion}
    />
  );
}

function show(frame: Frame = {}) {
  act(() => root.render(<Harness {...frame} />));
}

function button(label: string) {
  const target = [...host.querySelectorAll("button")].find((item) => item.textContent === label);
  if (!target) throw new Error(`Missing button: ${label}`);
  return target;
}
const queueButton = (action: string) =>
  host.querySelector<HTMLButtonElement>(`[data-slot="user-input-queue-${action}"]`);
const box = () => host.querySelector("textarea")!;
function send() {
  act(() => {
    box().focus();
    box().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as unknown as KeyboardEvent);
  });
}
function start() {
  show();
  act(() => {
    void body.onSubmitText?.("draft");
  });
}
async function expire() {
  start();
  await act(async () => receipt.resolve("A"));
  act(() => jest.advanceTimersByTime(21000));
}

beforeEach(() => {
  jest.useFakeTimers();
  contexts.push("private");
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
  contexts.length = 0;
  attempts.length = 0;
  conflict = undefined;
});

// 切换会话和业务上下文都不能带走含一次性上下文的待入队动作。
test("取回后入队失败只在原业务和原会话重试一次", async () => {
  await expire();
  show({ id: "A", queue: true, refuse: true });
  act(() => button(copy.restoreDraft).click());
  send();
  expect(queueButton("retry")).not.toBeNull();
  for (const change of [{ id: "B" }, { scope: "other" }, { readonly: true }, { snapshotId: "B" }]) {
    show({ id: "A", queue: true, ...change });
    expect(queueButton("retry")).toBeNull();
  }
  show({ id: "A", queue: true });
  const retry = queueButton("retry")!;
  act(() => {
    retry.click();
    retry.click();
  });
  const expected = ["A", "draft", "private", "scene", "draft"];
  expect(attempts).toEqual([expected, expected]);
  expect(queueButton("retry")).toBeNull();
});

// 两个队列的输入 ID 相同也不能跨会话操作，换实例后应销毁失败项。
test.each(["dispatch-one", "takeback"])("队列 %s 按来源会话恢复", (action) => {
  const frame = { id: "A", queue: true, withItem: true };
  show({ ...frame, refuse: true });
  act(() => queueButton(action)?.click());
  expect(queueButton("retry")).not.toBeNull();
  show({ ...frame, id: "B" });
  expect(queueButton("retry")).toBeNull();
  show(frame);
  act(() => queueButton("retry")?.click());
  expect(attempts).toEqual([
    ["A", "one"],
    ["A", "one"],
  ]);
  expect(box().value).toBe(action === "takeback" ? "queued" : "");
  show({ ...frame, refuse: true });
  act(() => queueButton(action)?.click());
  show({ ...frame, instance: "next" });
  show(frame);
  expect(queueButton("retry")).toBeNull();
});

// 可选快照缺失不能阻止手动恢复，有冲突的快照即使不渲染自定义正文也必须拦截。
test.each([null, "A"])("仅 Chat Doc 的宿主可取回并发送，创建回执为 %p", async (id) => {
  start();
  await act(async () => receipt.resolve(id));
  show({ id: "A", missing: true });
  act(() => jest.advanceTimersByTime(21000));
  expect(attempts).toEqual([]);
  show({ id: "A", snapshotId: "wrong", classic: true });
  expect(button(copy.restoreDraft).disabled).toBe(true);
  expect(box().disabled).toBe(true);
  show({ id: "A", missing: true });
  act(() => button(copy.restoreDraft).click());
  await act(async () => send());
  expect(attempts).toEqual([["A", "private", "scene", "draft"]]);
});

// 切走时取消自动发送，同时保留原业务下等待创建或投影的正文。
test.each([true, false])("业务切换前已收到回执 %p", async (confirmed) => {
  start();
  if (confirmed) await act(async () => receipt.resolve("A"));
  show({ scope: "other", id: "A" });
  if (!confirmed) await act(async () => receipt.resolve("A"));
  show({ id: "B" });
  expect(host.textContent).not.toContain(copy.restoreDraft);
  act(() => jest.advanceTimersByTime(30000));
  expect(host.textContent).not.toContain(copy.restoreDraft);
  show({ id: "A" });
  expect(attempts).toEqual([]);
  act(() => button(copy.restoreDraft).click());
  await act(async () => send());
  expect(attempts).toEqual([["A", "private", "scene", "draft"]]);
});

// 自动派发被拒绝后完整消息仍可手动重试，断线或未接手都不能删除记录。
test("上一条慢直发结束后未被接手的自动派发仍可重试", async () => {
  show({ id: "slow" });
  act(() => {
    void body.onSubmitText?.("previous");
  });
  show();
  contexts.push("hidden");
  act(() => inject({ type: "suggested-prompt", prompt: "next" }));
  send();
  await act(async () => receipt.resolve("A"));
  show({ id: "A", refuse: true });
  await act(async () => previous.resolve());
  show({ id: "A", disconnected: true });
  expect(button(copy.retrySend).disabled).toBe(true);
  show({ id: "A", refuse: true });
  await act(async () => button(copy.retrySend).click());
  show({ id: "A" });
  await act(async () => button(copy.retrySend).click());
  const payload = ["A", "hidden", "next"];
  expect(attempts.slice(1)).toEqual([payload, payload, payload]);
  expect(host.textContent).not.toContain(copy.retrySend);
});

// 恢复消息重新提交被忙碌守卫拦下时，隐藏引用与附件和正文必须一起保留。
test("慢直发期间重提取回的消息保留引用和附件", async () => {
  await expire();
  show({ id: "slow" });
  act(() => {
    void body.onSubmitText?.("previous");
  });
  show({ id: "A" });
  act(() => button(copy.restoreDraft).click());
  act(() => {
    inject({ type: "quote", quote: { text: "quoted" } });
    inject({ type: "file-reference", file: { name: "a", path: "a" } });
  });
  send();
  expect(button(copy.retrySend).disabled).toBe(true);
  await act(async () => previous.resolve());
  await act(async () => button(copy.retrySend).click());
  expect(attempts[1]).toEqual(["A", "private", "scene", expect.stringContaining("quoted"), "draft @./a"]);
});

// 自动生成引用跟随芯片跨越撤回和再次取回，删除芯片不得留下引用或误删手工文字。
test.each([true, false])("附件在取回之前添加 %p", async (before) => {
  await expire();
  show({ id: "A" });
  const attach = () => act(() => inject({ type: "file-reference", file: { name: "a", path: "a" } }));
  if (before) {
    act(() => inject({ type: "suggested-prompt", prompt: "typed @./a" }));
    attach();
  }
  act(() => button(copy.restoreDraft).click());
  if (!before) attach();
  show({ id: "B" });
  show({ id: "A" });
  act(() => button(copy.restoreDraft).click());
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="Remove a"]')?.click());
  await act(async () => send());
  expect(attempts).toEqual([["A", "private", "scene", before ? "typed @./a\ndraft" : "draft"]]);
});

// 连续取回沿用同一分隔边界，所有已取回的文字和上下文只随原会话重提。
test("连续取回两次后切走仍仅留下独立输入", async () => {
  await expire();
  contexts.push("second");
  await act(async () => body.onSubmitText?.("next"));
  act(() => jest.advanceTimersByTime(21000));
  show({ id: "A" });
  act(() => inject({ type: "suggested-prompt", prompt: "independent" }));
  act(() => button(copy.restoreDraft).click());
  act(() => button(copy.restoreDraft).click());
  expect(box().value).toBe("independent\ndraft\nnext");
  show({ id: "B" });
  expect(box().value).toBe("independent");
  await act(async () => send());
  show({ id: "A" });
  act(() => button(copy.restoreDraft).click());
  await act(async () => send());
  expect(attempts).toEqual([
    ["B", "independent"],
    ["A", "private", "scene", "second", "draft\nnext"],
  ]);
});

// 原业务的回执不能解除新业务的等待，返回后只在回执指定的会话展示待恢复内容。
test("新旧业务并发创建时按各自回执归属", async () => {
  start();
  const first = receipt;
  receipt = Promise.withResolvers<string | null>();
  show({ scope: "other" });
  act(() => {
    void body.onSubmitText?.("new");
  });
  await act(async () => first.resolve("A"));
  await act(async () => receipt.resolve("B"));
  show({ id: "B", scope: "other" });
  await act(async () => {});
  expect(attempts).toEqual([["B", "new"]]);
  show({ id: "B" });
  expect(host.textContent).not.toContain(copy.restoreDraft);
  show({ id: "A" });
  act(() => button(copy.restoreDraft).click());
  await act(async () => send());
  expect(attempts[1]).toEqual(["A", "private", "scene", "draft"]);
});

// 同一操作直接重做成功后，旧重试入口不得继续向同一项派发或重复取回。
test.each(["takeback", "dispatch-one"])("重复失败的 %s 直接成功后清除旧重试", (action) => {
  const frame = { id: "A", queue: true, withItem: true };
  show({ ...frame, refuse: true });
  act(() => queueButton(action)?.click());
  act(() => queueButton(action)?.click());
  show(frame);
  const retry = queueButton("retry")!;
  act(() => {
    queueButton(action)?.click();
    retry.click();
  });
  expect(queueButton("retry")).toBeNull();
  expect(attempts).toHaveLength(3);
  expect(box().value).toBe(action === "takeback" ? "queued" : "");
});

function submitFirst(queue: boolean) {
  show({ queue, classic: true });
  act(() => inject({ type: "suggested-prompt", prompt: "normal" }));
  send();
  expect(contexts).toEqual([]);
  expect(attempts).toEqual([]);
}

for (const queue of [false, true]) {
  const action = queue ? "入队" : "直发";

  // 其他标签页先切换会话时，首条消息及其隐藏上下文必须等待本次点击的目标。
  test.each([true, false])(`普通输入${action}只认创建回执，回执先到 %p`, async (first) => {
    submitFirst(queue);
    if (first) await act(async () => receipt.resolve("A"));
    show({ id: "B", queue });
    expect(attempts).toEqual([]);
    show({ id: "A", queue, snapshotId: "B" });
    if (!first) await act(async () => receipt.resolve("A"));
    expect(attempts).toEqual([]);
    show({ id: "A", queue, readonly: true });
    expect(attempts).toEqual([]);
    show({ id: "A", queue, disconnected: true });
    expect(attempts).toEqual([]);
    if (queue) {
      show({ id: "A", queue: false });
      expect(attempts).toEqual([]);
    }
    show({ id: "A", queue, classic: true, missing: true });
    show({ id: "A", queue });
    act(() => jest.advanceTimersByTime(30000));
    expect(attempts).toEqual([["A", ...(queue ? ["normal"] : []), "private", "scene", "normal"]]);
  });

  // 即使新实例恰好激活同名会话，切回和迟到的回执也不能恢复自动派发。
  test.each([true, false])(`切换实例撤销普通输入${action}，回执先到 %p`, async (first) => {
    submitFirst(queue);
    if (first) await act(async () => receipt.resolve("A"));
    show({ id: "B", instance: "next", queue });
    show({ id: "A", instance: "next", queue });
    show({ id: "A", queue });
    if (!first) await act(async () => receipt.resolve("A"));
    show({ id: "A", queue });
    expect(attempts).toEqual([]);
    expect(host.textContent).not.toContain(copy.restoreDraft);
  });

  // 业务切换只保留原目标下的恢复项，不能在新业务或切回时自动派发。
  test(`切换业务中断普通输入${action}`, async () => {
    submitFirst(queue);
    show({ id: "A", scope: "other", queue });
    await act(async () => receipt.resolve("A"));
    expect(host.textContent).not.toContain(copy.restoreDraft);
    show({ id: "B", queue });
    expect(host.textContent).not.toContain(copy.restoreDraft);
    show({ id: "A", queue });
    expect(attempts).toEqual([]);
    expect(button(copy.restoreDraft).disabled).toBe(false);
  });
}

// 创建失败或超时后晚到的会话不应触发补发，用户仍可以取回可见原文。
test.each(["空回执", "超时"])("普通输入收到%s后停止自动发送", async (scenario) => {
  submitFirst(false);
  if (scenario === "超时") act(() => jest.advanceTimersByTime(21000));
  await act(async () => receipt.resolve(scenario === "超时" ? "A" : null));
  show({ id: "A" });
  expect(attempts).toEqual([]);
  act(() => button(copy.restoreDraft).click());
  expect(box().value).toBe("normal");
});

// 直发结束只唤醒当前待发消息，已离开的实例不能在切回时重放。
test("上一次直发跨实例结束时不重放已确认的首条消息", async () => {
  show({ id: "slow" });
  act(() => {
    void body.onSubmitText?.("previous");
  });
  show();
  act(() => inject({ type: "suggested-prompt", prompt: "normal" }));
  send();
  await act(async () => receipt.resolve("A"));
  show({ id: "A" });
  show({ id: "A", instance: "next" });
  await act(async () => previous.resolve());
  show({ id: "A" });
  expect(attempts).toEqual([["slow", "private", "scene", "previous"]]);
  expect(host.textContent).not.toContain(copy.retrySend);
});

// 服务端在切换完成后才收到入队操作时，冲突回执只能在原目标恢复相同内容。
test("入队冲突切回原会话后手动重试", async () => {
  submitFirst(true);
  await act(async () => receipt.resolve("A"));
  show({ id: "A", queue: true });
  show({ id: "B", queue: true });
  act(() => conflict?.());
  expect(queueButton("retry")).toBeNull();
  expect(host.textContent).toContain(copy.returnToRetry);
  for (const state of [{ queue: false }, { queue: true, disconnected: true }]) {
    show({ id: "A", ...state });
    expect(queueButton("retry")?.disabled).toBe(true);
    expect(queueButton("dismiss")).not.toBeNull();
    act(() => queueButton("retry")?.click());
  }
  show({ id: "A", queue: true });
  expect(attempts).toHaveLength(1);
  act(() => queueButton("retry")?.click());
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  expect(queueButton("retry")).toBeNull();
  show({ id: "A", instance: "other", queue: true });
  show({ id: "A", queue: true });
  act(() => conflict?.());
  expect(queueButton("retry")).toBeNull();
});
