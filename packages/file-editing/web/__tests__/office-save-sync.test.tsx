import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { initializeHappyDomWindow } from "@fenix/ui-components/testing";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { type EditingClient, EditingError } from "../../contracts";
import { type FileEditingController, useFileEditing } from "../hooks/use-file-editing";

const win = initializeHappyDomWindow(new Window({ url: "https://localhost" }));
const restoredKeys = [
  "window",
  "document",
  "navigator",
  "IS_REACT_ACT_ENVIRONMENT",
  "MutationObserver",
  "HTMLElement",
  "HTMLInputElement",
  "Node",
  "NodeFilter",
  "Text",
  "Element",
  "SVGElement",
  "DocumentFragment",
  "CustomEvent",
  "DOMParser",
  "Event",
  "KeyboardEvent",
  "customElements",
  "ResizeObserver",
  "getComputedStyle",
  "getSelection",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "addEventListener",
  "removeEventListener",
  "dispatchEvent",
];
const savedGlobals = new Map(restoredKeys.map((key) => [key, (globalThis as Record<string, unknown>)[key]]));
afterAll(() => {
  const values = globalThis as Record<string, unknown>;
  for (const [key, value] of savedGlobals) {
    if (value === undefined) delete values[key];
    else values[key] = value;
  }
});

let root: Root;
let controller: FileEditingController;
let client: EditingClient;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function Probe({ environmentId = "env-a" }: { environmentId?: string }) {
  controller = useFileEditing({ environmentId, client });
  return null;
}
async function flush() {
  await act(async () => {});
}
beforeEach(() => {
  Object.assign(globalThis, { window: win, document: win.document, IS_REACT_ACT_ENVIRONMENT: true });
  root = createRoot(document.createElement("div"));
  const unavailable = async (): Promise<never> => {
    throw new Error("Office unavailable");
  };
  client = {
    capabilities: async () => ({
      textMaxBytes: 2097152,
      office: { enabled: false, extensions: [], maxBytes: 96468992 },
    }),
    readText: unavailable,
    saveText: unavailable,
    openOffice: unavailable,
    saveOffice: unavailable,
    getSession: unavailable,
    overwriteOffice: unavailable,
    closeOffice: unavailable,
    discardOffice: unavailable,
    cancelOfficeRefresh: unavailable,
  };
  act(() => root.render(<Probe />));
});
afterEach(() => {
  act(() => root.unmount());
});

// 工作区保存必须先等待 iframe 同步，期间新输入不能被旧一代回执清脏。
test("Office save awaits provider sync and retains input made during sync", async () => {
  const sync = deferred<boolean>();
  let commands = 0;
  const session = {
    id: "sync-session",
    state: "editing" as const,
    conflict: false,
    lastSavedAt: null,
    version: "v1",
    expiresAt: Date.now() + 100000,
    initialization: { scriptUrl: "https://docs.example.test/api.js", config: {} },
    maxBytes: 96468992,
  };
  client.openOffice = async () => session;
  client.saveOffice = async () => {
    commands++;
    return { saveId: "sync-save" };
  };
  client.getSession = async () => ({ ...session, saveId: "sync-save", lastSavedAt: 1, version: "v2" });
  act(() => {
    void controller.ensureLoaded("sync.docx", "office");
  });
  await flush();
  act(() => controller.markOfficeDirty("sync.docx", true));
  controller.registerOfficeSave("sync.docx", () => sync.promise);
  let saving!: Promise<boolean>;
  act(() => {
    saving = controller.save("sync.docx");
  });
  await flush();
  expect(commands).toBe(0);
  expect(controller.buffers["sync.docx"]?.saving).toBe(true);
  act(() => controller.markOfficeDirty("sync.docx", true));
  sync.resolve(true);
  await act(async () => {
    expect(await saving).toBe(false);
  });
  expect(commands).toBe(0);
  expect(controller.buffers["sync.docx"]?.dirty).toBe(true);
});

// 同步失败或缺少活跃 iframe 都不能伪造保存成功，更不能清除草稿。
test.each([
  "missing",
  "false",
] as const)("Office %s synchronization preserves dirty and sends no save command", async (mode) => {
  let commands = 0;
  client.openOffice = async () => ({
    id: "unsynced",
    state: "editing",
    conflict: false,
    lastSavedAt: null,
    version: "v1",
    expiresAt: Date.now() + 100000,
    initialization: { scriptUrl: "https://docs.example.test/api.js", config: {} },
    maxBytes: 96468992,
  });
  client.saveOffice = async () => {
    commands++;
    return { saveId: "false-save" };
  };
  act(() => {
    void controller.ensureLoaded("unsynced.docx", "office");
  });
  await flush();
  act(() => controller.markOfficeDirty("unsynced.docx", true));
  if (mode === "false") controller.registerOfficeSave("unsynced.docx", async () => false);
  let saved = true;
  await act(async () => {
    saved = await controller.save("unsynced.docx");
  });
  expect(saved).toBe(false);
  expect(commands).toBe(0);
  expect(controller.buffers["unsynced.docx"]?.dirty).toBe(true);
  expect(controller.buffers["unsynced.docx"]?.error).toBeTruthy();
});

// 保存后的关闭回执仍可能迟到，新输入不能被关闭收尾移除。
test("new Office edits during close acknowledgement keep the draft and block leave", async () => {
  const close = deferred<void>();
  const session = {
    id: "closing-session",
    state: "editing" as const,
    conflict: false,
    lastSavedAt: null,
    version: "v1",
    expiresAt: Date.now() + 100000,
    initialization: { scriptUrl: "https://docs.example.test/api.js", config: {} },
    maxBytes: 96468992,
  };
  client.openOffice = async () => session;
  client.saveOffice = async () => ({ saveId: "closing-save" });
  client.getSession = async () => ({ ...session, saveId: "closing-save", lastSavedAt: 1, version: "v2" });
  client.closeOffice = async () => close.promise;
  act(() => {
    void controller.ensureLoaded("close.docx", "office");
  });
  await flush();
  controller.registerOfficeSave("close.docx", async () => true);
  act(() => controller.markOfficeDirty("close.docx", true));
  let leaving!: Promise<boolean>;
  let decision!: Promise<void>;
  act(() => {
    leaving = controller.beforeLeave();
  });
  act(() => {
    decision = controller.resolveGuard("save");
  });
  await flush();
  act(() => controller.markOfficeDirty("close.docx", true));
  close.resolve();
  await act(async () => {
    await decision;
  });
  expect(controller.buffers["close.docx"]?.dirty).toBe(true);
  expect(controller.guard?.error?.code).toBe("busy");
  await act(async () => {
    await controller.resolveGuard("cancel");
  });
  expect(await leaving).toBe(false);
});

// 冲突覆盖确认的只是原保存代次，冲突后输入不能被旧结果的覆盖回执清脏。
test.each([
  false,
  true,
])("Office overwrite preserves edits newer than conflicted generation (%s)", async (newerInput) => {
  const session = {
    id: "conflict-session",
    state: "editing" as const,
    conflict: false,
    lastSavedAt: null,
    version: "v1",
    expiresAt: Date.now() + 100000,
    initialization: { scriptUrl: "https://docs.example.test/api.js", config: {} },
    maxBytes: 96468992,
  };
  client.openOffice = async () => session;
  client.saveOffice = async () => ({ saveId: "conflict-save" });
  client.getSession = async () => ({ ...session, state: "conflict", conflict: true, saveId: "conflict-save" });
  client.overwriteOffice = async () => ({
    ...session,
    saveId: "conflict-save",
    lastSavedAt: 1,
    version: "saved-original-generation",
  });
  act(() => {
    void controller.ensureLoaded("conflict.docx", "office");
  });
  await flush();
  controller.registerOfficeSave("conflict.docx", async () => true);
  act(() => controller.markOfficeDirty("conflict.docx", true));
  await act(async () => {
    await controller.save("conflict.docx");
  });
  if (newerInput) act(() => controller.markOfficeDirty("conflict.docx", true));
  await act(async () => {
    await controller.overwrite("conflict.docx");
  });
  expect(controller.buffers["conflict.docx"]?.dirty).toBe(newerInput);
});

// 服务端保存失败后的重试必须重新发出相同 opId，不能永远只轮询已失败状态。
test("Office failed save retry reissues the same operation and then clears dirty", async () => {
  const operations: string[] = [];
  const session = {
    id: "retry-session",
    state: "editing" as const,
    conflict: false,
    lastSavedAt: null,
    version: "v1",
    expiresAt: Date.now() + 100000,
    initialization: { scriptUrl: "https://docs.example.test/api.js", config: {} },
    maxBytes: 96468992,
  };
  client.openOffice = async () => session;
  client.saveOffice = async (_id, opId) => {
    operations.push(opId);
    return { saveId: "retry-save" };
  };
  client.getSession = async () =>
    operations.length === 1
      ? {
          ...session,
          state: "save-failed",
          saveId: "retry-save",
          error: { code: "unavailable", message: "Download failed" },
        }
      : { ...session, saveId: "retry-save", lastSavedAt: 1, version: "v2" };
  act(() => {
    void controller.ensureLoaded("retry.docx", "office");
  });
  await flush();
  controller.registerOfficeSave("retry.docx", async () => true);
  act(() => controller.markOfficeDirty("retry.docx", true));
  await act(async () => {
    await controller.save("retry.docx");
  });
  expect(controller.buffers["retry.docx"]?.dirty).toBe(true);
  await act(async () => {
    await controller.save("retry.docx");
  });
  expect(operations).toHaveLength(2);
  expect(operations[0]).toBe(operations[1]);
  expect(controller.buffers["retry.docx"]?.dirty).toBe(false);
});

// 内层显式保存可以早于或晚于缓存同步，只有工作区回执才能清脏并放行关闭。
test.each(["before", "after"] as const)("Office toolbar save %s cache sync commits once and closes", async (order) => {
  const { EditingPane } = await import("../components/editing-pane");
  const { I18nextProvider } = await import("react-i18next");
  const { createInstance } = await import("i18next");
  const { FILE_EDITING_NS, fileEditingResources } = await import("../i18n");
  const i18n = createInstance();
  await i18n.init({ lng: "zh", initAsync: false, resources: { zh: { [FILE_EDITING_NS]: fileEditingResources.zh } } });
  const file = "book.xlsx";
  const session = {
    id: "toolbar",
    state: "editing" as const,
    version: "v1",
    conflict: false,
    lastSavedAt: null,
    expiresAt: Date.now() + 60000,
    initialization: { scriptUrl: `https://docs.example.test/${order}.js`, config: {} },
    maxBytes: 96468992,
  };
  let events!: Record<string, (event?: { data: unknown }) => void>;
  const originalAppend = document.head.appendChild;
  const browser = window as unknown as { DocsAPI?: unknown };
  const previousApi = browser.DocsAPI;
  browser.DocsAPI = {
    DocEditor: class {
      constructor(_id: string, config: { events: typeof events }) {
        events = config.events;
      }
      destroyEditor() {}
    },
  };
  document.head.appendChild = <T extends Node>(node: T): T => {
    if (node.nodeName !== "SCRIPT") return originalAppend.call(document.head, node) as T;
    queueMicrotask(() => node.dispatchEvent(new win.Event("load") as unknown as Event));
    return node;
  };
  let commands = 0;
  let closed = 0;
  const commit = deferred<void>();
  client.openOffice = async () => session;
  client.saveOffice = async () => ({ saveId: String(++commands) });
  client.getSession = async () => {
    if (commands > (order === "after" ? 1 : 0)) await commit.promise;
    return { ...session, saveId: String(commands), lastSavedAt: commands, version: "v2" };
  };
  client.closeOffice = async () => {
    closed++;
  };
  function Workspace() {
    controller = useFileEditing({ environmentId: "env-a", client });
    return (
      <I18nextProvider i18n={i18n}>
        <EditingPane controller={controller} path={file} kind="office" />
      </I18nextProvider>
    );
  }
  const host = document.createElement("div");
  act(() => root.unmount());
  root = createRoot(host);
  try {
    act(() => root.render(<Workspace />));
    await flush();
    act(() => events.onDocumentReady?.());
    const edit = () => events.onDocumentStateChange?.({ data: true });
    const sync = () => events.onDocumentStateChange?.({ data: false });
    const saveInside = () => events.onSaveDocument?.({ data: new ArrayBuffer(8) });
    if (order === "after") {
      act(edit);
      act(sync);
      await act(async () => {
        await controller.save(file);
      });
      expect(host.textContent).toContain("已保存");
    }
    act(edit);
    if (order === "after") act(sync);
    await flush();
    const baseline = order === "after" ? 1 : 0;
    expect(commands).toBe(baseline);
    expect(host.textContent).toContain("未保存的修改");
    act(saveInside);
    act(saveInside);
    await flush();
    expect(host.textContent).toContain("正在保存到工作区");
    if (order === "before") {
      expect(commands).toBe(0);
      act(sync);
    }
    await flush();
    expect(commands).toBe(baseline + 1);
    expect(controller.buffers[file]?.dirty).toBe(true);
    const closing = controller.requestClose(file);
    expect(controller.guard).toBeNull();
    expect(closed).toBe(0);
    await act(async () => {
      commit.resolve();
      expect(await closing).toBe(true);
    });
    expect(closed).toBe(1);
    expect(commands).toBe(baseline + 1);
    expect(controller.guard).toBeNull();
  } finally {
    commit.resolve();
    document.head.appendChild = originalAppend;
    if (previousApi === undefined) delete browser.DocsAPI;
    else browser.DocsAPI = previousApi;
  }
});

// 丢失命令或查询响应、覆盖冲突及连续点击后，第二次显式保存必须取得自己的回执。
test.each([
  "post",
  "poll",
  "overwrite",
  "queued",
  "newer",
  "lateConflict",
] as const)("Office generation after %s", async (mode) => {
  const file = "again.xlsx";
  const session = {
    id: "again",
    state: "editing" as const,
    conflict: false,
    lastSavedAt: null,
    version: "v1",
    expiresAt: Date.now() + 60000,
    initialization: { scriptUrl: "https://docs.example.test/api.js", config: {} },
    maxBytes: 96468992,
  };
  const first = deferred<void>();
  const second = deferred<void>();
  const operations: string[] = [];
  let polls = 0;
  client.openOffice = async () => session;
  client.saveOffice = async (_id, opId) => {
    operations.push(opId);
    if ((mode === "post" || mode === "lateConflict") && operations.length === 1) throw new Error("response lost");
    if (mode === "lateConflict") throw new EditingError("conflict", "conflict");
    return { saveId: String(operations.length) };
  };
  client.getSession = async () => {
    if (operations.length === 1) {
      if (mode === "poll" && !polls++) throw new Error("poll failed");
      if (mode === "overwrite") return { ...session, conflict: true, state: "conflict", saveId: "1" };
      await first.promise;
      return { ...session, saveId: "1", lastSavedAt: 1, version: "v2" };
    }
    await second.promise;
    return { ...session, saveId: "2", lastSavedAt: 2, version: "v3" };
  };
  client.overwriteOffice = async () => {
    await first.promise;
    return { ...session, saveId: "1", lastSavedAt: 1, version: "v2" };
  };
  await act(async () => controller.ensureLoaded(file, "office"));
  controller.registerOfficeSave(file, async () => true);
  const edit = () => controller.markOfficeDirty(file, true);
  act(edit);
  let initial!: Promise<boolean>;
  act(() => {
    initial = controller.save(file);
  });
  await flush();
  expect(operations).toHaveLength(1);
  if (mode === "overwrite")
    act(() => {
      void controller.overwrite(file);
    });
  act(edit);
  let saving!: Promise<boolean>;
  act(() => {
    saving = controller.save(file);
    expect(controller.save(file)).toBe(saving);
  });
  if (mode === "newer") act(edit);
  first.resolve();
  await flush();
  if (mode === "lateConflict") {
    expect(await saving).toBe(false);
    expect(controller.buffers[file]?.conflict).toBe(true);
    await act(async () => {
      expect(await controller.overwrite(file)).toBe(true);
    });
    expect(controller.buffers[file]).toMatchObject({ dirty: true, saving: false, conflict: false });
    return;
  }
  if (mode === "newer") {
    expect(await initial).toBe(true);
    expect(operations).toHaveLength(1);
    expect(controller.buffers[file]).toMatchObject({ dirty: true, saving: false });
    return;
  }
  expect(operations).toHaveLength(2);
  expect(operations[0]).not.toBe(operations[1]);
  expect(controller.buffers[file]).toMatchObject({ dirty: true, saving: true });
  second.resolve();
  await act(async () => {
    expect(await saving).toBe(true);
  });
  expect(controller.buffers[file]).toMatchObject({ dirty: false, saving: false, version: "v3" });
});
