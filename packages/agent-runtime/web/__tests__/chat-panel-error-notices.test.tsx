import { afterEach, expect, spyOn, test } from "bun:test";
import {
  appendEntryText,
  createPublicError,
  ensureEntry,
  getAgentStatus,
  initChatDocStructure,
  initSessionDocStructure,
  setSessionInfo,
} from "@fenix/chat-channel";
import { act } from "react";
import * as Y from "yjs";
import type { ChatTimelineRenderContext } from "../index";
import { renderPanel, update } from "./helpers/chat-panel-render-fixture";
import {
  type FakeWebSocket,
  legacySockets,
  restoreFakeWebSocket,
  syncSockets,
  type win,
} from "./helpers/chat-panel-runtime-fixture";

afterEach(restoreFakeWebSocket);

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

// 首次历史证明未送达时只开放恢复；有状态的会话正文和旧动作仍不可达。
test("当前快照未绑定时仍能看到恢复入口并发起重试", async () => {
  let rendered = false;
  const h = await renderPanel(() => {
    rendered = true;
    return null;
  }, "history-recovery-scope");
  try {
    act(() => syncSockets()[0]!.closeFromServer(1011, "closed"));
    h.receive({
      type: "yjs:history-incomplete",
      docs: [`chat:${h.key}`],
      generation: "notices-g1",
      reason: "too_large",
      bytes: 100,
      limitBytes: 10,
    });
    const alert = h.container.querySelector(`[role="alert"]`);
    expect(alert?.textContent).toContain("History sync incomplete");
    expect(h.container.querySelector(`[role="log"]`)).toBeNull();
    expect(rendered).toBe(false);
    const retry = alert?.querySelector("button");
    expect(retry?.disabled).toBe(false);
    const socketsBefore = legacySockets().length;
    act(() => retry!.click());
    expect(legacySockets()).toHaveLength(socketsBefore + 1);
    expect(h.container.querySelector(`[role="alert"] button`)?.getAttribute("aria-busy")).toBe("true");
    expect(rendered).toBe(false);
  } finally {
    h.cleanup();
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

// 真实双 Y.Doc 只透传等待归属，拒权后旧 renderer 和默认回退不得再展示或操作。
test("撤权使正文端口与权限/提问旧回调一同失效", async () => {
  const contexts: ChatTimelineRenderContext[] = [];
  const h = await renderPanel((context) => {
    contexts.push(context);
    return context.turns.map((turn) => turn.visibleResult.text).join(" ");
  });
  const chat = new Y.Doc();
  const session = new Y.Doc();
  try {
    act(() => syncSockets()[0]!.closeFromServer(1011, "unavailable"));
    initChatDocStructure(chat);
    initSessionDocStructure(session);
    const turnId = "live-turn";
    ensureEntry(chat, { entryId: "entry", turnId, kind: "message", role: "assistant" });
    appendEntryText(chat, "entry", "text", "text", "authorized prior response");
    setSessionInfo(session, {
      sessionId: "ses-notices",
      status: "ready",
      replayState: "complete",
      activeTurnId: turnId,
      activeTurnStatus: "awaiting_permission",
    });
    const sessionRoot = session.getMap("root");
    const permission = new Y.Map<unknown>();
    permission.set("turnId", turnId);
    permission.set("status", "pending");
    permission.set("options", [{ label: "secret permission choice" }]);
    (sessionRoot.get("pendingPermissions") as Y.Map<Y.Map<unknown>>).set("private-request-id", permission);
    const question = new Y.Map<unknown>();
    question.set("status", "pending");
    question.set("questions", [{ question: "private question payload" }]);
    (sessionRoot.get("pendingQuestions") as Y.Map<Y.Map<unknown>>).set("private-question-id", question);
    update(h.socket, `chat:${h.key}`, chat);
    update(h.socket, `session:${h.key}`, session);
    h.receive({ type: "yjs:sync-complete", docs: [`chat:${h.key}`, `session:${h.key}`], generation: "notices-g1" });
    await act(async () => Bun.sleep(300));
    const issued = contexts.at(-1);
    if (!issued) throw new Error("timeline renderer was not reached");
    expect(h.container.querySelector("[role=log]")?.textContent).toContain("authorized prior response");
    expect(issued.turns[0]?.presentation).toMatchObject({ outcome: "pending", waitingForUser: true });
    expect(issued.pendingUserActionTurnIds).toEqual([turnId]);
    expect(issued.hasUnattributedPendingUserAction).toBe(true);
    for (const secret of [
      "secret permission choice",
      "private-request-id",
      "private question payload",
      "private-question-id",
    ])
      expect(JSON.stringify(issued)).not.toContain(secret);
    const frames = h.socket.sent.length;
    act(() => h.socket.closeFromServer(4003, "unauthorized"));
    expect(h.container.textContent).toContain("Cannot access this agent");
    expect(h.container.textContent).not.toContain("authorized prior response");
    expect(issued.renderDefault()).toBeNull();
    expect(issued.renderVisibleResult(issued.turns[0]!.visibleResult)).toBeNull();
    act(() => issued.actions.applySuggestedPrompt?.("stale draft"));
    expect(h.socket.sent).toHaveLength(frames);
  } finally {
    chat.destroy();
    session.destroy();
    h.cleanup();
  }
});

// 授权换代后先收回旧正文，只有新认证连接的完整基线才能重新发布。
test("new authorization scope cannot republish previous timeline", async () => {
  const contexts: ChatTimelineRenderContext[] = [];
  const h = await renderPanel((context) => {
    contexts.push(context);
    return context.turns.map((t) => t.visibleResult.text).join(" ");
  }, "scope-1");
  const chat = new Y.Doc();
  const session = new Y.Doc();
  try {
    act(() => syncSockets()[0]!.closeFromServer(1011, "unavailable"));
    initChatDocStructure(chat);
    initSessionDocStructure(session);
    ensureEntry(chat, { entryId: "fixture", turnId: "turn_fixture", kind: "message", role: "assistant" });
    appendEntryText(chat, "fixture", "text", "text", "fixture old answer");
    setSessionInfo(session, { sessionId: "ses-notices", status: "ready", replayState: "complete" });
    update(h.socket, `chat:${h.key}`, chat);
    update(h.socket, `session:${h.key}`, session);
    h.receive({ type: "yjs:sync-complete", docs: [`chat:${h.key}`, `session:${h.key}`], generation: "notices-g1" });
    await act(async () => Bun.sleep(300));
    const issued = contexts.at(-1)!;
    expect(issued.turns[0]?.visibleResult.text).toBe("fixture old answer");
    await h.paint(true, "scope-2");
    expect(issued.renderDefault()).toBeNull();
    expect(h.container.querySelector("[role=log]")?.textContent ?? "").not.toContain("fixture old answer");
    const next = legacySockets().at(-1)!;
    expect(next).not.toBe(h.socket);
    const fresh = new Y.Doc();
    try {
      act(() => next.open());
      initChatDocStructure(fresh);
      ensureEntry(fresh, { entryId: "new-entry", turnId: "turn_new", kind: "message", role: "assistant" });
      appendEntryText(fresh, "new-entry", "text", "text", "fixture new answer");
      update(next, `chat:${h.key}`, fresh);
      update(next, `session:${h.key}`, session);
      act(() =>
        next.onmessage?.({
          data: JSON.stringify({
            type: "yjs:sync-complete",
            docs: [`chat:${h.key}`, `session:${h.key}`],
            generation: "notices-g1",
          }),
        } as MessageEvent),
      );
      await act(async () => Bun.sleep(300));
      expect(contexts.at(-1)?.historyScopeKey).not.toBe(issued.historyScopeKey);
      expect(h.container.querySelector("[role=log]")?.textContent).toContain("fixture new answer");
      expect(h.container.querySelector("[role=log]")?.textContent).not.toContain("fixture old answer");
    } finally {
      fresh.destroy();
    }
  } finally {
    chat.destroy();
    session.destroy();
    h.cleanup();
  }
});

// 保活旧面板切为不可见后，不再接受旧的草稿动作。
test("inactive keep-alive panel retires previous timeline context", async () => {
  const contexts: ChatTimelineRenderContext[] = [];
  const h = await renderPanel((context) => {
    contexts.push(context);
    return context.turns.map((t) => t.visibleResult.text).join(" ");
  });
  const chat = new Y.Doc();
  const session = new Y.Doc();
  try {
    act(() => syncSockets()[0]!.closeFromServer(1011, "unavailable"));
    initChatDocStructure(chat);
    initSessionDocStructure(session);
    ensureEntry(chat, { entryId: "fixture", turnId: "turn_fixture", kind: "message", role: "assistant" });
    appendEntryText(chat, "fixture", "text", "text", "fixture old answer");
    setSessionInfo(session, { sessionId: "ses-notices", status: "ready", replayState: "complete" });
    update(h.socket, `chat:${h.key}`, chat);
    update(h.socket, `session:${h.key}`, session);
    h.receive({ type: "yjs:sync-complete", docs: [`chat:${h.key}`, `session:${h.key}`], generation: "notices-g1" });
    await act(async () => Bun.sleep(300));
    const issued = contexts.at(-1)!;
    expect(issued.turns[0]?.visibleResult.text).toBe("fixture old answer");
    await h.paint(false);
    act(() => issued.actions.applySuggestedPrompt?.("fixture stale draft"));
    expect(h.container.querySelector("textarea")?.value).not.toBe("fixture stale draft");
  } finally {
    chat.destroy();
    session.destroy();
    h.cleanup();
  }
});
