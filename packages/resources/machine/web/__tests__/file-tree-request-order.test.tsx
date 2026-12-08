import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { UI_COMPONENTS_NS, uiComponentsResources } from "@fenix/ui-components/i18n";
import { initializeHappyDomWindow } from "@fenix/ui-components/testing";
import { Window } from "happy-dom";
import { createInstance } from "i18next";
import { act } from "react";
import type { Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import * as events from "../api/file-events";
import * as files from "../api/fs";
import { MACHINE_NS, machineResources } from "../i18n";

const win = initializeHappyDomWindow(new Window({ url: "https://localhost" }));
const globals = globalThis as Record<string, unknown>;
const keys = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLSelectElement",
  "HTMLTextAreaElement",
  "NodeFilter",
  "CustomEvent",
  "MouseEvent",
  "KeyboardEvent",
  "Image",
  "Element",
  "Node",
  "Event",
  "MutationObserver",
  "ResizeObserver",
  "customElements",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "getComputedStyle",
  "IS_REACT_ACT_ENVIRONMENT",
];
const originals = new Map(keys.map((key) => [key, globals[key]]));
for (const key of keys) globals[key] = (win as unknown as Record<string, unknown>)[key];
globals.window = win;
// React 的输入事件和 Radix 的弹窗在加载时读取 DOM 能力。
const { createRoot } = await import("react-dom/client");
const { FileTreeTab } = await import("../components/FileTreeTab");
const i18n = createInstance();
await i18n.init({
  lng: "zh",
  initAsync: false,
  resources: { zh: { [MACHINE_NS]: machineResources.zh, [UI_COMPONENTS_NS]: uiComponentsResources.zh } },
});
const treeSpy = spyOn(files.fsApi, "tree");
const renameSpy = spyOn(files.fsApi, "rename");
const mkdirSpy = spyOn(files.fsApi, "mkdir");
const revalidateSpy = spyOn(files, "revalidateWorkspaceTree");
const eventsSpy = spyOn(events, "openFileEventsConnection");
let handlers: events.FileEventsHandlers;
let root: Root;
let host: HTMLElement;
let moved: Array<{ oldPath: string; newPath: string }>;
const response = (paths: string[]) => ({ success: true as const, data: { paths } });
const revalidated = (paths: string[]) => ({ status: "updated" as const, etag: "latest", tree: { paths } });
beforeEach(() => {
  const browser = win as unknown as Record<string, unknown>;
  for (const key of keys) globals[key] = browser[key];
  Object.assign(globals, {
    window: win,
    document: win.document,
    navigator: win.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  for (const key of ["requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle"]) {
    const value = browser[key];
    if (typeof value === "function") globals[key] = value.bind(win);
  }
  Object.defineProperty(win.HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 320 });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  treeSpy.mockReset();
  mkdirSpy.mockReset();
  moved = [];
  renameSpy.mockImplementation(async (_env, oldPath, newPath) => ({ success: true, data: { oldPath, newPath } }));
  revalidateSpy.mockReset();
  eventsSpy.mockReset();
  treeSpy.mockResolvedValue(response(["initial.txt"]));
  revalidateSpy.mockResolvedValue(revalidated(["event.txt"]));
  eventsSpy.mockImplementation((_id, callbacks) => {
    handlers = callbacks;
    return { isOpen: () => true, close: () => {} };
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
afterAll(() => {
  treeSpy.mockRestore();
  renameSpy.mockRestore();
  mkdirSpy.mockRestore();
  revalidateSpy.mockRestore();
  eventsSpy.mockRestore();
  for (const [key, value] of originals) {
    if (value === undefined) delete globals[key];
    else globals[key] = value;
  }
});
function render() {
  act(() =>
    root.render(
      <I18nextProvider i18n={i18n}>
        <FileTreeTab
          envId="env-a"
          onPreviewFile={() => {}}
          onReferenceFile={() => {}}
          onFilesChanged={(change) => moved.push(...change.moved)}
        />
      </I18nextProvider>,
    ),
  );
}
async function flush() {
  await act(async () => {});
}
function shown(path: string) {
  return host.querySelector(`[data-tree-item][data-node-id="${path}"]`) !== null;
}

function clickButton(label: string, role: "dialog" | "menu", within = "") {
  const button = findButton(label, role, within);
  expect(button).toBeDefined();
  act(() => button?.click());
}

function findButton(label: string, role: "dialog" | "menu", within = "") {
  return [...document.querySelectorAll<HTMLButtonElement>(`[role="${role}"] ${within} button`)].find(
    (button) => button.textContent?.trim() === label,
  );
}

function useRow(path: string, type: "contextmenu" | "click", ctrlKey = false) {
  const row = host.querySelector(`[data-tree-item][data-node-id="${path}"]`);
  expect(row).not.toBeNull();
  act(() => row?.dispatchEvent(new win.MouseEvent(type, { bubbles: true, ctrlKey, clientX: 12, clientY: 12 })));
}

function enterFolderName(value: string) {
  const input = document.querySelector<HTMLInputElement>('[role="dialog"] input');
  if (!input) throw new Error("missing folder name input");
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
  });
}

// 在当前浏览位置创建目录，等刷新确认后再允许移动，创建本身不移动文件。
test("移动弹窗可新建子目录并选为目标", async () => {
  treeSpy.mockResolvedValue(response(["notes.md", "user/archive/"]));
  mkdirSpy.mockImplementation(async (_env, path) => ({ success: true, data: { path } }));
  render();
  await flush();
  useRow("notes.md", "contextmenu");
  clickButton("移动", "menu");
  clickButton("我的文件", "dialog");
  clickButton("archive", "dialog");
  clickButton("新建文件夹", "dialog");
  enterFolderName("本周");
  const refreshed = Promise.withResolvers<ReturnType<typeof response>>();
  treeSpy.mockReturnValueOnce(refreshed.promise);
  clickButton("确认", "dialog");
  await flush();
  expect(mkdirSpy.mock.calls.map(([env, path]) => [env, path])).toEqual([["env-a", "user/archive/本周"]]);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("我的文件 / archive / 本周");
  expect(document.querySelector('[role="dialog"] [role="status"]')?.textContent).toContain("加载中");
  expect(findButton("移动到此处", "dialog")?.disabled).toBe(true);
  expect(moved).toEqual([]);
  refreshed.resolve(response(["notes.md", "user/archive/本周/"]));
  await flush();
  clickButton("移动到此处", "dialog");
  await flush();
  expect(moved).toEqual([{ oldPath: "notes.md", newPath: "user/archive/本周/notes.md" }]);
});

// 表单校验失败或取消后，原目标和所选文件仍可继续使用。
test("取消新建保留原移动目标", async () => {
  treeSpy.mockResolvedValue(response(["notes.md", "user/archive/"]));
  render();
  await flush();
  useRow("notes.md", "contextmenu");
  clickButton("移动", "menu");
  clickButton("我的文件", "dialog");
  clickButton("archive", "dialog");
  clickButton("新建文件夹", "dialog");
  enterFolderName("非法/目录");
  clickButton("确认", "dialog");
  expect(document.querySelector('[role="dialog"] input')?.getAttribute("aria-invalid")).toBe("true");
  const cancel = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] form button')].find(
    (button) => button.textContent?.trim() === "取消",
  );
  expect(cancel).toBeDefined();
  act(() => cancel?.click());
  expect(mkdirSpy.mock.calls).toHaveLength(0);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("我的文件 / archive");
  clickButton("移动到此处", "dialog");
  await flush();
  expect(moved).toEqual([{ oldPath: "notes.md", newPath: "user/archive/notes.md" }]);
});

// 移动单项时从目录选择落点，空目录可用，进入目录不会提前提交。
test("右键移动单个文件到我的文件中的空目录", async () => {
  treeSpy.mockResolvedValue(response(["notes.md", "user/archive/"]));
  render();
  await flush();
  useRow("notes.md", "contextmenu");
  clickButton("移动", "menu");
  expect(document.querySelector('[role="dialog"] input') !== null).toBe(false);
  expect(findButton("已在此处", "dialog")?.disabled).toBe(true);
  clickButton("我的文件", "dialog");
  clickButton("archive", "dialog");
  expect(moved).toEqual([]);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("没有子文件夹");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("我的文件 / archive");
  clickButton("移动到此处", "dialog");
  await flush();
  expect(moved).toEqual([{ oldPath: "notes.md", newPath: "user/archive/notes.md" }]);
});

// 批量确认使用右键打开时的整组路径，返回上级后能把它们移到分区根。
test("多选移动可通过面包屑返回并确认分区根", async () => {
  treeSpy.mockResolvedValue(response(["reports/notes.md", "reports/draft.md", "user/archive/"]));
  render();
  await flush();
  useRow("reports", "click");
  useRow("reports/notes.md", "click");
  useRow("reports/draft.md", "click", true);
  useRow("reports/notes.md", "contextmenu");
  clickButton("移动", "menu");
  clickButton("我的文件", "dialog");
  clickButton("archive", "dialog");
  clickButton("我的文件", "dialog", 'nav[aria-label="当前路径"]');
  clickButton("移动到此处", "dialog");
  await flush();
  expect(moved).toEqual([
    { oldPath: "reports/notes.md", newPath: "user/notes.md" },
    { oldPath: "reports/draft.md", newPath: "user/draft.md" },
  ]);
});

// 同名项保持原位，部分成功后可换目录重试，已移动项不再提交。
test("部分移动成功后只重试仍未移动的文件", async () => {
  treeSpy.mockResolvedValue(response(["notes.md", "draft.md", "user/notes.md", "user/archive/"]));
  render();
  await flush();
  useRow("notes.md", "click");
  useRow("draft.md", "click", true);
  useRow("notes.md", "contextmenu");
  clickButton("移动", "menu");
  clickButton("我的文件", "dialog");
  treeSpy.mockResolvedValue(response(["notes.md", "user/draft.md", "user/notes.md", "user/archive/"]));
  clickButton("移动到此处", "dialog");
  await flush();
  expect(moved).toEqual([{ oldPath: "draft.md", newPath: "user/draft.md" }]);
  expect(findButton("移动到此处", "dialog")?.disabled).toBe(true);
  clickButton("archive", "dialog");
  clickButton("移动到此处", "dialog");
  await flush();
  expect(moved).toEqual([
    { oldPath: "draft.md", newPath: "user/draft.md" },
    { oldPath: "notes.md", newPath: "user/archive/notes.md" },
  ]);
});

// 自身和后代不得作为目录移动的目标，取消应保留原来的文件树。
test("不能将目录移入自身或子目录", async () => {
  treeSpy.mockResolvedValue(response(["reports/archive/"]));
  render();
  await flush();
  useRow("reports", "contextmenu");
  clickButton("移动", "menu");
  clickButton("reports", "dialog");
  expect(findButton("移动到此处", "dialog")?.disabled).toBe(true);
  clickButton("archive", "dialog");
  expect(findButton("移动到此处", "dialog")?.disabled).toBe(true);
  clickButton("取消", "dialog");
  expect(document.querySelector('[role="dialog"]') !== null).toBe(false);
  expect(moved).toEqual([]);
});

// 初始请求比事件回源晚返回时，不能把已经更新的文件树倒退到旧快照。
test("event tree supersedes a late initial tree response", async () => {
  const pending = Promise.withResolvers<ReturnType<typeof response>>();
  treeSpy.mockReturnValue(pending.promise);
  render();
  act(() => handlers.onOpen());
  await flush();
  expect(shown("event.txt")).toBe(true);
  pending.resolve(response(["stale.txt"]));
  await flush();
  expect(shown("event.txt")).toBe(true);
  expect(shown("stale.txt")).toBe(false);
});

// 手动刷新发起更新请求后，之前的事件回源必须被取消，不能覆盖刷新结果。
test("manual tree refresh supersedes a pending event revalidation", async () => {
  render();
  await flush();
  const pending = Promise.withResolvers<ReturnType<typeof revalidated>>();
  revalidateSpy.mockReturnValue(pending.promise);
  act(() => handlers.onOpen());
  treeSpy.mockResolvedValue(response(["fresh.txt"]));
  const refresh = host.querySelector<HTMLButtonElement>('button[aria-label="刷新"]');
  if (!refresh) throw new Error("refresh button missing");
  act(() => refresh.click());
  await flush();
  expect(shown("fresh.txt")).toBe(true);
  pending.resolve(revalidated(["stale-event.txt"]));
  await flush();
  expect(shown("fresh.txt")).toBe(true);
  expect(shown("stale-event.txt")).toBe(false);
});
