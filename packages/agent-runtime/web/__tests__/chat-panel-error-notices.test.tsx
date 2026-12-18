import { afterEach, expect, spyOn, test } from "bun:test";
import {
  appendEntryText,
  createDeterministicRcsSessionId,
  createPublicError,
  encodeYjsUpdateFrame,
  ensureEntry,
  getAgentStatus,
  initChatDocStructure,
  initSessionDocStructure,
  PERI_USER_INPUT_QUEUE_CAPABILITY,
  replaceUserInputQueueItems,
  setAgentStatus,
  setSessionInfo,
  setUserInputQueueState,
} from "@fenix/chat-channel";
import { UI_COMPONENTS_NS, uiComponentsResources } from "@fenix/ui-components/i18n";
import { pushContext, removeContext } from "@fenix/web-runtime/chat/context-queue";
import { ChatPageVisibleContext } from "@fenix/web-runtime/hooks/use-page-visible";
import { createInstance } from "i18next";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import * as Y from "yjs";
import { ChatPanel } from "../agent-panel/ChatPanel";
import { AGENT_CHAT_NS, agentChatResources } from "../i18n";
import {
  type FakeWebSocket,
  installFakeWebSocket,
  legacySockets,
  restoreFakeWebSocket,
  syncSockets,
  win,
} from "./helpers/chat-panel-runtime-fixture";

afterEach(restoreFakeWebSocket);

/** 使用真实面板和真实帧，覆盖卡片选择、历史消息与发送入口。 */
async function renderPanel() {
  installFakeWebSocket();
  const globals = globalThis as Record<string, unknown>;
  globals.getComputedStyle = win.getComputedStyle.bind(win);
  globals.ResizeObserver = win.ResizeObserver;
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: win.localStorage });
  win.localStorage.setItem("active_org_id", "org-notices");
  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    initAsync: false,
    resources: { en: { [AGENT_CHAT_NS]: agentChatResources.en, [UI_COMPONENTS_NS]: uiComponentsResources.en } },
  });
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ success: true, data: { spaces: [] } }),
  );
  const container = win.document.createElement("div");
  const root = createRoot(container as unknown as HTMLElement);
  const show = (contextKey = "work", sessionId = "inst-notices", visible = true) =>
    act(async () =>
      root.render(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(
            ChatPageVisibleContext.Provider,
            { value: visible },
            createElement(ChatPanel, {
              agentId: "env-notices",
              sessionId,
              contextKey,
              hideSidebar: true,
              hostPorts: {
                authState: "ready",
                userId: "user-notices",
                usePeriTaskViews: () => ({ state: { tasks: [], loaded: true } }),
              },
            }),
          ),
        ),
      ),
    );
  await show();
  const socket = legacySockets()[0]!;
  const key = createDeterministicRcsSessionId("env-notices", "user-notices", "inst-notices");
  act(() => socket.open());
  const receive = (frame: Record<string, unknown>) =>
    act(() => socket.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent));
  return {
    container,
    show,
    socket,
    key,
    receive,
    cleanup: () => {
      act(() => root.unmount());
      fetch.mockRestore();
      win.localStorage.clear();
      if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
      else Reflect.deleteProperty(globalThis, "localStorage");
    },
  };
}

/** 将内存文档投递到旧通道，不绕过 runtime 的快照读取路径。 */
function update(socket: FakeWebSocket, name: string, doc: Y.Doc) {
  act(() =>
    socket.onmessage?.({ data: encodeYjsUpdateFrame(name, "notices-g1", Y.encodeStateAsUpdate(doc)) } as MessageEvent),
  );
}

/** 从真实面板发起新建操作，通知必须关联本标签页实际发送的命令。 */
function requestNewSession(container: ReturnType<typeof win.document.createElement>, socket: FakeWebSocket): string {
  const button = [...container.querySelectorAll("button")].find((item) => item.textContent?.includes("New Thread"));
  expect(button).toBeDefined();
  act(() => button!.click());
  const raw = socket.sent.findLast((frame) => typeof frame === "string" && frame.includes('"create_session"'));
  expect(typeof raw).toBe("string");
  return JSON.parse(raw as string).commandId;
}

// 1011 降级后不伪造 Error ID；接管完成无卡片，历史不完整只保留一条恢复反馈。
test("健康接管静默，缺失历史展示唯一恢复提示", async () => {
  const h = await renderPanel();
  const chat = new Y.Doc();
  const session = new Y.Doc();
  try {
    act(() => syncSockets()[0]!.closeFromServer(1011, "private reason"));
    expect(h.container.textContent).not.toContain("ID: WS_1011");
    initChatDocStructure(chat);
    initSessionDocStructure(session);
    setSessionInfo(session, { sessionId: "ses-notices", status: "ready", replayState: "complete" });
    update(h.socket, `chat:${h.key}`, chat);
    update(h.socket, `session:${h.key}`, session);
    h.receive({ type: "error", payload: createPublicError("SYNC_RELAY.SYNC_FAILED") });
    h.receive({ type: "yjs:sync-complete", docs: [`chat:${h.key}`, `session:${h.key}`], generation: "notices-g1" });
    await act(async () => {
      await Bun.sleep(300);
    });
    expect(h.container.querySelectorAll('[role="alert"]')).toHaveLength(0);
    h.receive({
      type: "yjs:history-incomplete",
      docs: [`chat:${h.key}`],
      generation: "notices-g1",
      reason: "too_large",
      bytes: 100,
      limitBytes: 10,
    });
    expect(h.container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(h.container.textContent).toContain("History sync incomplete");
    expect(h.container.textContent).not.toContain("SYNC_RELAY.SYNC_FAILED");
  } finally {
    h.cleanup();
    chat.destroy();
    session.destroy();
  }
});

// 本轮失败归属于消息，重复 WS/Agent 投影不应再堆顶部卡片；独立操作失败仍可见。
test("消息与顶部同 ID 只出现一次，独立操作错误保留", async () => {
  const h = await renderPanel();
  const chat = new Y.Doc();
  const session = new Y.Doc();
  const error = createPublicError("AGENT_RUNTIME.REQUEST_FAILED");
  const operation = createPublicError("ACTION.OUTCOME_UNKNOWN");
  try {
    act(() => syncSockets()[0]!.closeFromServer(1011, "closed"));
    initChatDocStructure(chat);
    initSessionDocStructure(session);
    const entry = ensureEntry(chat, {
      entryId: "assistant-notices",
      role: "assistant",
      kind: "message",
      turnId: "turn-notices",
    });
    appendEntryText(chat, "assistant-notices", "block-notices", "text", "Answer failed");
    entry.set("error", error);
    entry.set("status", "error");
    setSessionInfo(session, { sessionId: "ses-notices", status: "ready", replayState: "complete" });
    getAgentStatus(session).set("publicError", error);
    update(h.socket, `chat:${h.key}`, chat);
    update(h.socket, `session:${h.key}`, session);
    h.receive({ type: "error", payload: error });
    await act(async () => {
      await Bun.sleep(10);
    });
    await act(async () => {
      await Bun.sleep(300);
    });
    const commandId = requestNewSession(h.container, h.socket);
    h.receive({ type: "action_error", commandId, error: operation });
    expect(h.container.textContent?.split(error.id)).toHaveLength(2);
    expect(h.container.textContent).toContain(operation.id);
  } finally {
    h.cleanup();
    chat.destroy();
    session.destroy();
  }
});

// 自动重连期间先反馈正在恢复，真实终态结束后仍保留故障反馈。
test.each([1006, 4500])("关闭码 %s 保持自动重连与终态故障的反馈区别", async (code) => {
  const h = await renderPanel();
  const error = createPublicError("SYNC_RELAY.CONNECTION_LOST");
  try {
    h.receive({ type: "error", payload: error });
    act(() => h.socket.closeFromServer(code, "lost"));
    if (code === 1006) {
      expect(h.container.textContent).toContain("Reconnecting");
      expect(h.container.querySelector('[role="alert"]')).toBeNull();
    } else {
      expect(h.container.querySelector('[role="alert"]')?.textContent).toContain(error.id);
      expect(h.container.textContent).not.toContain("Reconnecting");
    }
  } finally {
    h.cleanup();
  }
});

// 独立操作失败必须各自可见，成功回执只结算自己的命令。
test("独立操作失败不覆盖未知结果，回执只清理对应项", async () => {
  const h = await renderPanel();
  const unknown = createPublicError("ACTION.OUTCOME_UNKNOWN");
  const failed = createPublicError("ACTION.FAILED");
  const chat = new Y.Doc();
  const session = new Y.Doc();
  try {
    act(() => syncSockets()[0]!.closeFromServer(1011, "closed"));
    initChatDocStructure(chat);
    initSessionDocStructure(session);
    ensureEntry(chat, { entryId: "previous-answer", role: "assistant", kind: "message", turnId: "previous-turn" });
    appendEntryText(chat, "previous-answer", "previous-block", "text", "Previous answer");
    setSessionInfo(session, { sessionId: "ses-notices", status: "ready", replayState: "complete" });
    update(h.socket, `chat:${h.key}`, chat);
    update(h.socket, `session:${h.key}`, session);
    await act(async () => {
      await Bun.sleep(300);
    });
    const first = requestNewSession(h.container, h.socket);
    h.receive({ type: "action_error", commandId: first, error: unknown });
    const second = requestNewSession(h.container, h.socket);
    h.receive({ type: "action_error", commandId: second, error: failed });
    expect(h.container.textContent).toContain(unknown.id);
    expect(h.container.textContent).toContain(failed.id);
    h.receive({ type: "action_ack", commandId: second, status: "committed" });
    expect(h.container.textContent).toContain(unknown.id);
    expect(h.container.textContent).not.toContain(failed.id);
    const close = h.container.querySelector<HTMLButtonElement>('[aria-label="Dismiss error"]');
    act(() => close?.click());
    expect(h.container.textContent).not.toContain(unknown.id);
  } finally {
    h.cleanup();
    chat.destroy();
    session.destroy();
  }
});

// 未恢复的连接错误没有消息承载时，不能被临时操作提示的五秒计时器隐藏。
test("尚未恢复的同步故障持续保留可见反馈", async () => {
  const h = await renderPanel();
  const error = createPublicError("SYNC_RELAY.SYNC_FAILED");
  const timers: Array<() => void> = [];
  const timeout = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number) => {
    if (delay === 5_000) timers.push(callback);
    return 0;
  }) as typeof setTimeout);
  try {
    act(() => syncSockets()[0]!.closeFromServer(1011, "unconfirmed"));
    h.receive({ type: "error", payload: error });
    expect(h.container.textContent).toContain(error.id);
    act(() => {
      for (const callback of timers) callback();
    });
    expect(h.container.querySelector('[role="alert"]')?.textContent).toContain(error.id);
  } finally {
    timeout.mockRestore();
    h.cleanup();
  }
});

/** 仅记录写入动作连接的入队命令，避免把状态投影当作发送证据。 */
function enqueues(socket: FakeWebSocket) {
  return socket.sent.flatMap((raw) => {
    if (typeof raw !== "string") return [];
    const frame = JSON.parse(raw) as Record<string, unknown>;
    return frame.action === "enqueue_user_input" ? [frame] : [];
  });
}

/** 重新进入会立即重建已断开的连接，跳过自动重连的随机退避。 */
function reconnect() {
  act(() => {
    win.dispatchEvent(
      new win.CustomEvent("agent:entered", {
        detail: { envId: "env-notices", instanceUid: "inst-notices" },
      }),
    );
  });
  const socket = legacySockets().at(-1)!;
  act(() => socket.open());
  return socket;
}

// 服务端明确拒绝后，断线卸载聊天界面不能丢掉附件和已消费的上下文，也不能自动重放。
test.each(["retry", "dismiss", "switch", "org", "limited"])("面板重连后按原归属处理被拒的入队消息 %s", async (mode) => {
  const h = await renderPanel();
  const chat = new Y.Doc();
  const session = new Y.Doc();
  const button = (name: string) =>
    h.container.querySelector<HTMLButtonElement>(`[data-slot="user-input-queue-${name}"]`);
  const bind = async (socket: FakeWebSocket) => {
    update(socket, `chat:${h.key}`, chat);
    update(socket, `session:${h.key}`, session);
    const deadline = Date.now() + 1500;
    while (!button("item") && Date.now() < deadline)
      await act(async () => {
        await Bun.sleep(15);
      });
    expect(button("item")?.textContent).toContain("previous");
  };
  try {
    act(() => syncSockets()[0]!.closeFromServer(1011, "closed"));
    initChatDocStructure(chat);
    initSessionDocStructure(session);
    setSessionInfo(session, { sessionId: "ses-notices", status: "ready", replayState: "complete" });
    setAgentStatus(session, { capabilities: { [PERI_USER_INPUT_QUEUE_CAPABILITY]: true } });
    setUserInputQueueState(session, { enabled: true, generation: "queue-1" });
    replaceUserInputQueueItems(session, [
      { inputId: "existing", state: "queued", content: "previous", originalDraft: "" },
    ]);
    await bind(h.socket);
    pushContext("private", "original context", h.key);
    act(() => {
      win.dispatchEvent(
        new win.CustomEvent("file-tree:reference", {
          detail: { envId: "env-notices", name: "report.pdf", path: "report.pdf" },
        }),
      );
    });
    act(() => h.container.querySelector<HTMLButtonElement>('[data-slot="chat-composer-send"]')!.click());
    const original = enqueues(h.socket)[0]!;
    expect(original).toMatchObject({ expectedSessionId: "ses-notices" });
    expect(JSON.stringify(original.content)).toContain("original context");
    expect(JSON.stringify(original.content)).toContain("report.pdf");
    h.receive({
      type: "action_error",
      commandId: original.commandId,
      error: createPublicError(mode === "limited" ? "ACTION.RATE_LIMITED" : "ACTION.VERSION_CONFLICT"),
    });
    expect(button("retry")).not.toBeNull();
    act(() => h.socket.closeFromServer(1006, "lost"));
    expect(h.container.querySelector("textarea")).toBeNull();
    if (mode === "switch" || mode === "org") {
      if (mode === "org") win.localStorage.setItem("active_org_id", "other-org");
      await h.show("work", mode === "switch" ? "another-instance" : "inst-notices");
      win.localStorage.setItem("active_org_id", "org-notices");
      await h.show();
      const returned = legacySockets().at(-1)!;
      expect(returned).not.toBe(h.socket);
      act(() => returned.open());
      await bind(returned);
      expect(enqueues(returned)).toEqual([]);
      expect(button("retry")).toBeNull();
      return;
    }
    // keep-alive 只隐藏原槽位，其实例身份与恢复记录保持不变。
    await h.show("work", "inst-notices", false);
    await h.show();
    const socket = reconnect();
    expect(socket).not.toBe(h.socket);
    expect(enqueues(socket)).toEqual([]);
    expect(button("retry")).not.toBeNull();
    await h.show("other");
    expect(button("retry")).toBeNull();
    await h.show();
    expect(button("retry")).not.toBeNull();
    const retry = mode !== "dismiss";
    const action = button(retry ? "retry" : "dismiss")!;
    act(() => {
      action.click();
      action.click();
    });
    expect(button("retry")).toBeNull();
    const sent = enqueues(socket);
    expect(sent).toHaveLength(retry ? 1 : 0);
    if (retry) {
      expect(sent[0]?.expectedSessionId).toBe("ses-notices");
      expect(sent[0]?.content).toEqual(original.content);
      expect(sent[0]?.originalDraft).toEqual(original.originalDraft);
      expect(sent[0]?.commandId).not.toBe(original.commandId);
    }
    act(() => socket.closeFromServer(1006, "lost"));
    reconnect();
    expect(button("retry")).toBeNull();
  } finally {
    removeContext("private", h.key);
    h.cleanup();
    chat.destroy();
    session.destroy();
  }
});
