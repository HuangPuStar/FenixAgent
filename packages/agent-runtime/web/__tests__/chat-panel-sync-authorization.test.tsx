import { afterEach, expect, test } from "bun:test";
import {
  appendEntryText,
  ensureEntry,
  initChatDocStructure,
  initSessionDocStructure,
  setSessionInfo,
} from "@fenix/chat-channel";
import { encodeSyncFrame, SYNC_PROTOCOL_VERSION, type SyncFrame } from "@fenix/chat-channel/server";
import {
  buildDirectoryPageSnapshot,
  buildDirectoryRootSnapshot,
  directoryPageDocId,
  directoryRootDocId,
} from "@fenix/chat-channel/sync-client";
import { act } from "react";
import * as Y from "yjs";
import type { ChatTimelineRenderContext } from "../index";
import { renderPanel, update } from "./helpers/chat-panel-render-fixture";
import { legacySockets, restoreFakeWebSocket, syncSockets } from "./helpers/chat-panel-runtime-fixture";

afterEach(restoreFakeWebSocket);

const GENERATION = "gen_session0001";
const CONTROL_DOC = `sync/control/${GENERATION}/0/control`;
const RUNTIME_DOC = `sync/runtime/${GENERATION}/0/runtime`;
const DIRECTORY_DOC = directoryRootDocId(GENERATION);
const DIRECTORY_PAGE_1 = directoryPageDocId(GENERATION, 1);
const CONTENT_DOC = `sync/content/${GENERATION}/1/content_a`;

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function contentUpdate(text: string, entryId = "turn_1:assistant"): Uint8Array {
  const doc = new Y.Doc();
  doc.transact(() => {
    const root = doc.getMap<unknown>("root");
    root.set("schemaVersion", 1);
    root.set("kind", "content");
    root.set("generation", GENERATION);
    root.set("blockIndex", 1);
    const records = new Y.Array<Record<string, unknown>>();
    root.set("records", records);
    records.push([
      {
        recordId: `rec_${entryId}`,
        entryId,
        entryOrder: 1,
        contentSlot: "text",
        partIndex: 0,
        kind: "text",
        payload: new TextEncoder().encode(text),
      },
    ]);
  });
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
}

function manifest(): SyncFrame {
  return {
    type: "MANIFEST",
    protocolVersion: SYNC_PROTOCOL_VERSION,
    generation: GENERATION,
    pointerRevision: 1,
    referenceRevision: 1,
    controlDocId: CONTROL_DOC,
    runtimeDocId: RUNTIME_DOC,
    directoryDocId: DIRECTORY_DOC,
    recoveryState: "ready",
  };
}

function directoryRootBase(deliveryId: string, latestPageId = DIRECTORY_PAGE_1): SyncFrame {
  const payload = buildDirectoryRootSnapshot(latestPageId);
  return {
    type: "DOC_BASE",
    protocolVersion: SYNC_PROTOCOL_VERSION,
    docId: DIRECTORY_DOC,
    generation: GENERATION,
    transportEpoch: "tx_1",
    subscriptionEpoch: "sub_1",
    syncAttemptId: "att_1",
    deliveryId,
    baseSeq: 0,
    mode: "full",
    payloadDigest: "sha256:test",
    encodedLength: payload.byteLength,
    payload: base64(payload),
  };
}

function directoryPageBase(deliveryId: string, docIds: readonly string[]): SyncFrame {
  return docBaseWithPayload(DIRECTORY_PAGE_1, deliveryId, buildDirectoryPageSnapshot(docIds, null));
}

function docBaseWithPayload(docId: string, deliveryId: string, payload: Uint8Array): SyncFrame {
  return {
    type: "DOC_BASE",
    protocolVersion: SYNC_PROTOCOL_VERSION,
    docId,
    generation: GENERATION,
    transportEpoch: "tx_1",
    subscriptionEpoch: "sub_1",
    syncAttemptId: "att_1",
    deliveryId,
    baseSeq: 0,
    mode: "full",
    payloadDigest: "sha256:test",
    encodedLength: payload.byteLength,
    payload: base64(payload),
  };
}

function docBase(docId: string, deliveryId: string, text = "hello"): SyncFrame {
  return docBaseWithPayload(docId, deliveryId, contentUpdate(text));
}

// 两条健康连接都必须按授权代次换代，新的双 Doc 基线不能混回旧同步正文。
test("scoped reload cannot inherit active sync session or previous content", async () => {
  const seen: ChatTimelineRenderContext[] = [];
  const h = await renderPanel((context) => {
    seen.push(context);
    return context.turns.map((t) => t.visibleResult.text).join(" ");
  }, "scope-A");
  async function expectPanelText(text: string) {
    const current = () => h.container.querySelector("[role=log]")?.textContent ?? "";
    for (let step = 0; step < 18 && !current().includes(text); step++) {
      await act(async () => Bun.sleep(100));
    }
    expect(current()).toContain(text);
  }
  const session = new Y.Doc();
  const oldChat = new Y.Doc();
  const newChat = new Y.Doc();
  const sync = syncSockets()[0]!;
  const emit = (frame: SyncFrame) => act(() => sync.onmessage?.({ data: encodeSyncFrame(frame) } as MessageEvent));
  try {
    initSessionDocStructure(session);
    setSessionInfo(session, { sessionId: "ses-notices", status: "ready", replayState: "complete" });
    initChatDocStructure(oldChat);
    initChatDocStructure(newChat);
    ensureEntry(newChat, { entryId: "fresh", turnId: "fresh-turn", kind: "message", role: "assistant" });
    appendEntryText(newChat, "fresh", "text", "text", "fixture fresh legacy baseline");
    update(h.socket, `chat:${h.key}`, oldChat);
    update(h.socket, `session:${h.key}`, session);
    h.receive({ type: "yjs:sync-complete", docs: [`chat:${h.key}`, `session:${h.key}`], generation: "notices-g1" });
    act(() => sync.open());
    emit(manifest());
    for (const [kind, id] of [
      ["control", CONTROL_DOC],
      ["runtime", RUNTIME_DOC],
    ] as const) {
      const doc = new Y.Doc();
      const root = doc.getMap("root");
      root.set("schemaVersion", 1);
      root.set("generation", GENERATION);
      root.set("kind", kind);
      emit(docBaseWithPayload(id, `dlv_${kind}`, Y.encodeStateAsUpdate(doc)));
      doc.destroy();
    }
    emit(directoryRootBase("dlv_root"));
    emit(directoryPageBase("dlv_page", [CONTENT_DOC]));
    emit(docBase(CONTENT_DOC, "dlv_content", "fixture previous sync only"));
    await expectPanelText("fixture previous sync only");
    const issued = seen.at(-1)!;
    await h.paint(true, "scope-B");
    expect(syncSockets().at(-1)).not.toBe(sync);
    expect(sync.readyState).not.toBe(1);
    expect(issued.renderDefault()).toBeNull();
    expect(h.container.textContent).not.toContain("fixture previous sync only");
    const next = legacySockets().at(-1)!;
    act(() => next.open());
    update(next, `chat:${h.key}`, newChat);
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
    await act(async () => Bun.sleep(310));
    // Confirm the replacement scope can also admit a new, independently authenticated sync baseline.
    const freshSync = syncSockets().at(-1)!;
    expect(freshSync).not.toBe(sync);
    act(() => freshSync.open());
    const emitFresh = (frame: SyncFrame) =>
      act(() => freshSync.onmessage?.({ data: encodeSyncFrame(frame) } as MessageEvent));
    emitFresh(manifest());
    for (const [kind, id] of [
      ["control", CONTROL_DOC],
      ["runtime", RUNTIME_DOC],
    ] as const) {
      const doc = new Y.Doc();
      const root = doc.getMap("root");
      root.set("schemaVersion", 1);
      root.set("generation", GENERATION);
      root.set("kind", kind);
      emitFresh(docBaseWithPayload(id, `dlv_fresh_${kind}`, Y.encodeStateAsUpdate(doc)));
      doc.destroy();
    }
    emitFresh(directoryRootBase("dlv_fresh_root"));
    emitFresh(directoryPageBase("dlv_fresh_page", [CONTENT_DOC]));
    emitFresh(docBase(CONTENT_DOC, "dlv_fresh_content", "fixture new sync only"));
    await expectPanelText("fixture new sync only");
    expect(h.container.querySelector("[role=log]")?.textContent).toContain("fixture fresh legacy baseline");
    expect(h.container.querySelector("[role=log]")?.textContent).not.toContain("fixture previous sync only");
  } finally {
    session.destroy();
    oldChat.destroy();
    newChat.destroy();
    h.cleanup();
  }
});
