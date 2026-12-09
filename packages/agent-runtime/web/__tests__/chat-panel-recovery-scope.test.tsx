import { afterEach, expect, test } from "bun:test";
import {
  appendEntryText,
  ensureEntry,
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
} from "./helpers/chat-panel-runtime-fixture";

afterEach(restoreFakeWebSocket);

function receive(socket: FakeWebSocket, frame: Record<string, unknown>) {
  act(() => socket.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent));
}

function missing(docs: string[]) {
  return {
    type: "yjs:history-incomplete",
    docs,
    generation: "notices-g1",
    reason: "too_large",
    bytes: 100,
    limitBytes: 10,
  };
}

function baseline(socket: FakeWebSocket, key: string, text: string) {
  const chat = new Y.Doc();
  const session = new Y.Doc();
  try {
    initChatDocStructure(chat);
    initSessionDocStructure(session);
    ensureEntry(chat, { entryId: text, turnId: "turn-fixture", kind: "message", role: "assistant" });
    appendEntryText(chat, text, "text", "text", text);
    setSessionInfo(session, { sessionId: "ses-notices", status: "ready", replayState: "complete" });
    update(socket, `chat:${key}`, chat);
    update(socket, `session:${key}`, session);
    receive(socket, { type: "yjs:sync-complete", docs: [`chat:${key}`, `session:${key}`], generation: "notices-g1" });
  } finally {
    chat.destroy();
    session.destroy();
  }
}

// 换权后旧失败、忙态、帧和引用不可复活；B 的恢复只取决于 B 自己的失败与基线。
test.each([false, true])("authorization rebind isolates recovery (B fails: %s)", async (fails) => {
  const contexts: ChatTimelineRenderContext[] = [];
  const h = await renderPanel((context) => {
    contexts.push(context);
    return context.turns.map(({ visibleResult }) => visibleResult.text).join(" ");
  }, "scope-A");
  const oldDocs = [`chat:${h.key}`, `session:${h.key}`];
  const alert = () =>
    [...h.container.querySelectorAll('[role="alert"]')].find((e) => e.textContent?.includes("History sync incomplete"));
  try {
    act(() => syncSockets()[0]!.closeFromServer(1011, "local fixture"));
    baseline(h.socket, h.key, "old answer");
    await act(async () => Bun.sleep(300));
    const old = contexts.at(-1)!;
    expect(old.turns[0]?.visibleResult.text).toBe("old answer");
    h.receive(missing(oldDocs));
    expect(alert()?.textContent).toContain("2 document(s)");
    const oldRetry = alert()?.querySelector("button");
    act(() => oldRetry!.click());
    expect(alert()?.querySelector("button")?.getAttribute("aria-busy")).toBe("true");
    const staleSocket = legacySockets().at(-1)!;
    const staleMessage = staleSocket.onmessage;
    await h.paint(true, "scope-B");
    let next = legacySockets().at(-1)!;
    expect(next).not.toBe(staleSocket);
    expect(h.container.querySelector('[role="log"]')).toBeNull();
    expect(alert()).toBeUndefined();
    act(() => {
      staleMessage?.({ data: JSON.stringify(missing(oldDocs)) } as MessageEvent);
      oldRetry?.click();
      old.actions.applySuggestedPrompt?.("old draft");
    });
    expect(old.renderDefault()).toBeNull();
    expect(legacySockets().at(-1)).toBe(next);
    expect(alert()).toBeUndefined();
    act(() => next.open());
    if (fails) {
      receive(next, missing([oldDocs[0]!]));
      expect(alert()?.textContent).toContain("1 document(s)");
      expect(alert()?.querySelector("button")?.disabled).toBe(false);
      expect(h.container.querySelector('[role="log"]')).toBeNull();
      act(() => alert()!.querySelector("button")!.click());
      expect(legacySockets().at(-1)).not.toBe(next);
      next = legacySockets().at(-1)!;
      act(() => next.open());
    }
    baseline(next, h.key, "new answer");
    await act(async () => Bun.sleep(300));
    expect(alert()).toBeUndefined();
    expect(contexts.at(-1)?.turns[0]?.visibleResult.text).toBe("new answer");
    expect(h.container.textContent).not.toContain("old answer");
    expect(h.container.querySelector("textarea")?.value).not.toBe("old draft");
  } finally {
    h.cleanup();
  }
});
