import { afterEach, expect, test } from "bun:test";
import {
  createDeterministicRcsSessionId,
  encodeYjsReplaceFrame,
  encodeYjsUpdateFrame,
  initSessionDocStructure,
  setSessionInfo,
} from "@fenix/chat-channel";
import { act } from "react";
import * as Y from "yjs";
import {
  type FakeWebSocket,
  installFakeWebSocket,
  legacySockets,
  renderRuntime,
  restoreFakeWebSocket,
  win,
} from "./helpers/chat-panel-runtime-fixture";

afterEach(restoreFakeWebSocket);

function deliverDoc(socket: FakeWebSocket, docName: string, generation: string, replace = false) {
  const doc = new Y.Doc();
  const encode = replace ? encodeYjsReplaceFrame : encodeYjsUpdateFrame;
  act(() => socket.onmessage?.({ data: encode(docName, generation, Y.encodeStateAsUpdate(doc)) } as MessageEvent));
  doc.destroy();
}

function deliverSession(socket: FakeWebSocket, docName: string, generation: string, sessionId: string) {
  const doc = new Y.Doc();
  try {
    initSessionDocStructure(doc);
    setSessionInfo(doc, { sessionId, status: "ready", replayState: "complete" });
    act(() =>
      socket.onmessage?.({
        data: encodeYjsReplaceFrame(docName, generation, Y.encodeStateAsUpdate(doc)),
      } as MessageEvent),
    );
  } finally {
    doc.destroy();
  }
}

// 同一 socket 上的真实会话换代会撤销旧恢复闭包；只有新会话的同代证明可结算新失败。
test("ACP session replacement retires recovery and rejects obsolete generation frames", () => {
  installFakeWebSocket();
  const h = renderRuntime();
  const socket = legacySockets()[0]!;
  const key = h.latest.current!.rcsSessionKey!;
  const chat = `chat:${key}`;
  const session = `session:${key}`;
  const send = (type: string, generation: string, docs: string[]) =>
    act(() =>
      socket.onmessage?.({
        data: JSON.stringify({ type, generation, docs, reason: "backpressure", bytes: 100, limitBytes: 10 }),
      } as MessageEvent),
    );
  const seed = (id: string, generation: string, replace: boolean) => {
    const doc = new Y.Doc();
    try {
      initSessionDocStructure(doc);
      setSessionInfo(doc, { sessionId: id, status: "ready" });
      const encode = replace ? encodeYjsReplaceFrame : encodeYjsUpdateFrame;
      act(() => socket.onmessage?.({ data: encode(session, generation, Y.encodeStateAsUpdate(doc)) } as MessageEvent));
    } finally {
      doc.destroy();
    }
  };
  try {
    act(() => socket.open());
    deliverDoc(socket, chat, "g-A");
    seed("ses-A", "g-A", false);
    send("yjs:history-incomplete", "g-A", [chat, session]);
    expect(h.latest.current?.historyRecovery?.docs).toEqual([chat, session]);
    const oldRetry = h.latest.current!.retryHistoryRecovery;
    seed("ses-B", "g-B", true);
    expect(h.latest.current?.historyRecovery?.docs).toEqual([chat, session]);
    deliverDoc(socket, chat, "g-B", true);
    expect(h.latest.current?.historyRecovery?.docs).toEqual([chat, session]);
    send("yjs:history-incomplete", "g-A", [chat]);
    send("yjs:history-incomplete", "g-B", ["chat:unrelated"]);
    expect(h.latest.current?.historyRecovery?.docs).toEqual([chat, session]);
    send("yjs:history-incomplete", "g-B", [session]);
    expect(h.latest.current?.historyRecovery?.docs).toEqual([session]);
    act(oldRetry);
    expect(legacySockets()).toEqual([socket]);
    expect(h.latest.current?.historyRecoveryRetrying).toBe(false);
    send("yjs:sync-complete", "g-A", [session]);
    send("yjs:sync-complete", "g-B", [chat]);
    expect(h.latest.current?.historyRecovery?.docs).toEqual([session]);
    send("yjs:sync-complete", "g-B", [session]);
    expect(h.latest.current?.historyRecovery).toBeNull();
  } finally {
    h.unmount();
  }
});

// A 的未完成恢复不能被 B 的替换帧清除；只有 B 当前绑定才可结算。
test("keeps recovery actionable for B until its own session-bound dual-doc proof arrives", () => {
  installFakeWebSocket();
  const h = renderRuntime({ timelineRendererEnabled: true, timelineAccessScope: "scope-A" });
  const first = legacySockets()[0]!;
  const key = createDeterministicRcsSessionId("env-1", "user-1", "inst-1");
  const chat = `chat:${key}`;
  const session = `session:${key}`;
  try {
    act(() => first.open());
    deliverSession(first, session, "g-A", "ses-A");
    deliverDoc(first, chat, "g-A", true);
    act(() =>
      first.onmessage?.({
        data: JSON.stringify({
          type: "yjs:history-incomplete",
          generation: "g-A",
          docs: [chat, session],
          reason: "too_large",
          bytes: 100,
          limitBytes: 10,
        }),
      } as MessageEvent),
    );
    const retryA = h.latest.current!.retryHistoryRecovery;
    expect(h.latest.current?.historyRecovery).not.toBeNull();

    deliverDoc(first, chat, "g-B", true);
    deliverSession(first, session, "g-B", "ses-B");
    expect(h.latest.current?.historyRecovery?.docs).toEqual([chat, session]);
    act(retryA);
    expect(legacySockets()).toEqual([first]);

    act(() => h.latest.current?.retryHistoryRecovery());
    const retryB = legacySockets().at(-1)!;
    expect(retryB).not.toBe(first);
    expect(new URL(retryB.url).searchParams.get("acpSessionId")).toBe("ses-B");
    act(() => retryB.open());

    deliverSession(retryB, session, "g-B", "ses-A");
    deliverDoc(retryB, chat, "g-B", true);
    act(() =>
      retryB.onmessage?.({
        data: JSON.stringify({ type: "yjs:sync-complete", docs: [chat, session], generation: "g-B" }),
      } as MessageEvent),
    );
    expect(h.latest.current?.historyRecovery).not.toBeNull();
    expect(h.latest.current?.timelineSnapshotBound).toBe(false);

    deliverSession(retryB, session, "g-B", "ses-B");
    deliverDoc(retryB, chat, "g-B", true);
    expect(h.latest.current?.sessionState.acpSessionId).toBe("ses-B");
    act(() =>
      retryB.onmessage?.({
        data: JSON.stringify({ type: "yjs:sync-complete", docs: [chat, session], generation: "g-B" }),
      } as MessageEvent),
    );
    expect(h.latest.current?.historyRecovery).toBeNull();
    expect(h.latest.current?.timelineSnapshotBound).toBe(true);
  } finally {
    h.unmount();
  }
});

// 重连握手携带 A 时，同一连接随后切到 B 仍必须为 B 取得自己的证明，不能锁死在握手会话上。
test("proves a later session replacement after reconnecting with the previous session", () => {
  installFakeWebSocket();
  const h = renderRuntime({ timelineRendererEnabled: true, timelineAccessScope: "scope-A" });
  const key = createDeterministicRcsSessionId("env-1", "user-1", "inst-1");
  const chat = `chat:${key}`;
  const session = `session:${key}`;
  const complete = (socket: FakeWebSocket, generation: string) =>
    act(() =>
      socket.onmessage?.({
        data: JSON.stringify({ type: "yjs:sync-complete", docs: [chat, session], generation }),
      } as MessageEvent),
    );
  try {
    const first = legacySockets()[0]!;
    act(() => first.open());
    deliverSession(first, session, "g-A", "ses-A");
    deliverDoc(first, chat, "g-A", true);
    complete(first, "g-A");
    expect(h.latest.current?.timelineSnapshotBound).toBe(true);

    act(() => first.closeFromServer(4001, "instance_reclaimed"));
    act(() =>
      win.dispatchEvent(
        new win.CustomEvent("agent:entered", {
          detail: { envId: "env-1", instanceUid: "inst-1" },
        }),
      ),
    );
    const second = legacySockets().at(-1)!;
    expect(second).not.toBe(first);
    expect(new URL(second.url).searchParams.get("acpSessionId")).toBe("ses-A");
    act(() => second.open());
    deliverSession(second, session, "g-A2", "ses-A");
    deliverDoc(second, chat, "g-A2", true);
    complete(second, "g-A2");
    expect(h.latest.current?.timelineSnapshotBound).toBe(true);

    deliverDoc(second, chat, "g-B", true);
    deliverSession(second, session, "g-B", "ses-B");
    // 生产端换代只广播 replace 帧，不再补 sync-complete；证明必须由替换快照续签。
    expect(h.latest.current?.sessionState.acpSessionId).toBe("ses-B");
    expect(h.latest.current?.timelineSnapshotBound).toBe(true);
    expect(legacySockets()).toHaveLength(2);
  } finally {
    h.unmount();
  }
});

// 初始 sync-complete 缺失时，替换快照不能绕过初始授权门禁。
test("does not prove a replacement generation before the initial sync proof", () => {
  installFakeWebSocket();
  const h = renderRuntime({ timelineRendererEnabled: true, timelineAccessScope: "scope-A" });
  const socket = legacySockets()[0]!;
  const key = createDeterministicRcsSessionId("env-1", "user-1", "inst-1");
  const chat = `chat:${key}`;
  const session = `session:${key}`;
  try {
    act(() => socket.open());
    deliverSession(socket, session, "g-A", "ses-A");
    deliverDoc(socket, chat, "g-A", true);
    expect(h.latest.current?.timelineSnapshotBound).toBe(false);

    deliverDoc(socket, chat, "g-B", true);
    deliverSession(socket, session, "g-B", "ses-B");
    expect(h.latest.current?.sessionState.acpSessionId).toBe("ses-B");
    expect(h.latest.current?.timelineSnapshotBound).toBe(false);
  } finally {
    h.unmount();
  }
});

// 已有 A 的初始证明后，普通 A→B 切换应由当前连接同步，不得无故重连。
test("does not reconnect when a proven session is replaced on the current connection", () => {
  installFakeWebSocket();
  const h = renderRuntime({ timelineRendererEnabled: true, timelineAccessScope: "scope-A" });
  const socket = legacySockets()[0]!;
  const key = createDeterministicRcsSessionId("env-1", "user-1", "inst-1");
  const chat = `chat:${key}`;
  const session = `session:${key}`;
  const complete = (generation: string) =>
    act(() =>
      socket.onmessage?.({
        data: JSON.stringify({ type: "yjs:sync-complete", docs: [chat, session], generation }),
      } as MessageEvent),
    );
  try {
    act(() => socket.open());
    deliverSession(socket, session, "g-A", "ses-A");
    deliverDoc(socket, chat, "g-A", true);
    complete("g-A");
    expect(h.latest.current?.timelineSnapshotBound).toBe(true);

    deliverDoc(socket, chat, "g-B", true);
    deliverSession(socket, session, "g-B", "ses-B");
    expect(legacySockets()).toEqual([socket]);
    // 生产端换代只广播 replace 帧；证明在双文档提交时续签，不需要 sync-complete。
    expect(h.latest.current?.timelineSnapshotBound).toBe(true);
    expect(legacySockets()).toEqual([socket]);
  } finally {
    h.unmount();
  }
});
