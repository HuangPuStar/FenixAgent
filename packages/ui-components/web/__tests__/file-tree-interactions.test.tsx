import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createInstance } from "i18next";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { FileTreeArborist } from "../components/file-tree-arborist";
import { FileTreeContextMenu } from "../components/file-tree-context-menu";
import { parsePathsToTree, selectFileTreePaths } from "../components/file-tree-model";
import en from "../i18n/locales/en/uiComponents.json";
import { UI_COMPONENTS_NS } from "../i18n/namespace";
import { initializeHappyDomWindow } from "../testing";

const win = initializeHappyDomWindow(new Window({ url: "http://localhost" }));
const globals = globalThis as Record<string, unknown>;
const keys = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Image",
  "Node",
  "Event",
  "CustomEvent",
  "MutationObserver",
  "ResizeObserver",
  "customElements",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;
const originals = new Map(keys.map((key) => [key, globals[key]]));
const i18n = createInstance();
await i18n.init({
  lng: "en",
  initAsync: false,
  resources: { en: { [UI_COMPONENTS_NS]: en } },
  defaultNS: UI_COMPONENTS_NS,
});
let root: Root;
let host: HTMLElement;
const tree = parsePathsToTree(
  ["docs/a.md", "docs/b.md", "target/"],
  { "docs/a.md": 1794912000000, "docs/b.md": 1794912000000 },
  { "docs/a.md": 0, "docs/b.md": 1024 },
).filter((node) => node.path !== "user");

beforeEach(() => {
  for (const key of keys)
    globals[key] = key === "IS_REACT_ACT_ENVIRONMENT" ? true : (win as unknown as Record<string, unknown>)[key];
  globals.window = win;
  globals.requestAnimationFrame = win.requestAnimationFrame.bind(win);
  globals.cancelAnimationFrame = win.cancelAnimationFrame.bind(win);
  Object.defineProperty(win.HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 320 });
  host = win.document.createElement("div");
  win.document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  win.document.body.innerHTML = "";
});
afterAll(() => {
  for (const [key, value] of originals) {
    if (value === undefined) delete globals[key];
    else globals[key] = value;
  }
});

/** 渲染真实虚拟树，用父组件状态模拟受控选择。 */
function renderTree(initial: string[] = [], initialExpanded = ["docs"]) {
  const previews: string[] = [];
  const drags: string[] = [];
  let paths = initial;
  function Harness() {
    const [selection, setSelection] = useState({ paths: initial, anchor: initial[0] ?? null });
    const [expanded, setExpanded] = useState(initialExpanded);
    paths = selection.paths;
    return (
      <FileTreeArborist
        data={tree}
        expandedIds={expanded}
        selectedPaths={selection.paths}
        onSelect={(node, gesture) => {
          setSelection((current) =>
            selectFileTreePaths(current, node.path, ["docs", "docs/a.md", "docs/b.md", "target"], gesture),
          );
          if (!gesture.toggle && !gesture.range && !node.isDir) previews.push(node.path);
        }}
        onSelectionChange={(next) => setSelection({ paths: next, anchor: next[0] ?? null })}
        onDragStart={(_event, path) => drags.push(path)}
        onDragEnd={() => {}}
        onToggle={(path, open) =>
          setExpanded((current) => (open ? [...new Set([...current, path])] : current.filter((item) => item !== path)))
        }
        onRefresh={() => {}}
        onNewFile={() => {}}
      />
    );
  }
  try {
    act(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <Harness />
        </I18nextProvider>,
      ),
    );
  } catch (error) {
    if (error instanceof AggregateError) throw error.errors[0];
    throw error;
  }
  return { previews, drags, selected: () => paths };
}
function row(path: string): HTMLElement {
  const node = host.querySelector<HTMLElement>(`[data-node-id="${path}"]`);
  if (!node) throw new Error(`Missing row ${path}`);
  return node;
}
function click(path: string, modifiers: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean } = {}) {
  act(() => row(path).dispatchEvent(new win.MouseEvent("click", { bubbles: true, ...modifiers })));
}

describe("虚拟文件树交互", () => {
  // 元数据标签新增的嵌套节点和 Tooltip 不能截断受控多选及原生拖动事件。
  test("从文件大小文字多选并拖动时保留整组选择与完整元数据", () => {
    const calls = renderTree();
    const size = (path: string, text: string) => {
      const label = [...row(path).querySelectorAll("span")].find((element) => element.textContent === text);
      if (!label) throw new Error(`Missing file size ${path}`);
      return label;
    };
    act(() => size("docs/a.md", "0 B").dispatchEvent(new win.MouseEvent("click", { bubbles: true })));
    act(() => size("docs/b.md", "1.0 KB").dispatchEvent(new win.MouseEvent("click", { bubbles: true, metaKey: true })));
    act(() => size("docs/a.md", "0 B").dispatchEvent(new win.Event("dragstart", { bubbles: true })));
    expect(calls.selected()).toEqual(["docs/a.md", "docs/b.md"]);
    expect(calls.drags).toEqual(["docs/a.md"]);
    expect(calls.previews).toEqual(["docs/a.md"]);
    expect(row("docs/a.md").closest('[role="treeitem"]')?.getAttribute("aria-selected")).toBe("true");
    const selected = row("docs/b.md").closest('[role="treeitem"]');
    expect(selected?.getAttribute("aria-selected")).toBe("true");
    expect(selected?.getAttribute("aria-label")).toContain("1,024 bytes");
    expect(selected?.getAttribute("aria-label")).toContain("modified");
  });

  // 修饰键点击目录图标与点击行文字遵循相同选择规则，不能意外展开目录。
  test.each([
    { name: "Cmd", modifiers: { metaKey: true }, expected: ["docs/a.md", "target"] },
    { name: "Ctrl", modifiers: { ctrlKey: true }, expected: ["docs/a.md", "target"] },
    { name: "Shift", modifiers: { shiftKey: true }, expected: ["docs/a.md", "docs/b.md", "target"] },
  ])("$name 点击目录图标只修改选择", ({ modifiers, expected }) => {
    const calls = renderTree(["docs/a.md"]);
    act(() =>
      row("target")
        .querySelector<HTMLButtonElement>("button")
        ?.dispatchEvent(new win.MouseEvent("click", { bubbles: true, ...modifiers })),
    );
    expect(calls.selected()).toEqual(expected);
    expect(row("target").closest('[role="treeitem"]')?.getAttribute("aria-expanded")).toBe("false");
    expect(calls.previews).toEqual([]);
  });

  // 普通单击保留预览习惯，多选修饰键不能打开额外预览。
  test("单击预览，Cmd/Ctrl 和 Shift 只改变选择", () => {
    const calls = renderTree();
    click("docs/a.md");
    click("docs/b.md", { metaKey: true });
    expect(calls.selected()).toEqual(["docs/a.md", "docs/b.md"]);
    expect(calls.previews).toEqual(["docs/a.md"]);
    click("target", { shiftKey: true });
    expect(calls.selected()).toEqual(["docs/b.md", "target"]);
    expect(calls.previews).toEqual(["docs/a.md"]);
  });

  // 外部刷新重建树时仍应还原整组高亮和可访问的选择状态。
  test("受控多选同步到可访问状态且不出现复选框", () => {
    renderTree(["docs/a.md", "docs/b.md"]);
    expect(row("docs/a.md").closest('[role="treeitem"]')?.getAttribute("aria-selected")).toBe("true");
    expect(row("docs/b.md").closest('[role="treeitem"]')?.getAttribute("aria-selected")).toBe("true");
    expect(host.querySelector('input[type="checkbox"]')).toBeNull();
  });

  // 原生拖动由容器统一编排，不能被第三方树的单树拖动后端拦截。
  test("文件行发出拖动起点，行内不再提供直接删除", () => {
    const calls = renderTree(["docs/a.md", "docs/b.md"]);
    expect(row("docs/a.md").getAttribute("draggable")).toBe("true");
    act(() => row("docs/a.md").dispatchEvent(new win.Event("dragstart", { bubbles: true })));
    expect(calls.drags).toEqual(["docs/a.md"]);
    expect(host.querySelector('button[title="Delete"]')).toBeNull();
  });

  // 折叠目录不取消其子文件选择，重新展开时视觉和 aria 状态必须一致。
  test("折叠后重新展开仍还原子项选择", () => {
    const calls = renderTree(["docs/a.md"]);
    act(() => row("docs").querySelector<HTMLButtonElement>("button")?.click());
    expect(calls.selected()).toEqual(["docs/a.md"]);
    act(() => row("docs").querySelector<HTMLButtonElement>("button")?.click());
    expect(row("docs/a.md").closest('[role="treeitem"]')?.getAttribute("aria-selected")).toBe("true");
  });

  // 刷新时目录可能处于折叠状态，稍后展开仍须恢复外层保留的选择。
  test("初始隐藏的选中项展开后恢复 aria 选择", () => {
    renderTree(["docs/a.md"], []);
    act(() => row("docs").querySelector<HTMLButtonElement>("button")?.click());
    expect(row("docs/a.md").closest('[role="treeitem"]')?.getAttribute("aria-selected")).toBe("true");
  });
});

describe("多选右键菜单", () => {
  // 菜单必须支持键盘进入与逐项导航，不能依赖鼠标点击危险操作。
  test("打开菜单聚焦首项，方向键切换菜单项", () => {
    act(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <FileTreeContextMenu
            state={{ x: 10, y: 10, path: "docs/a.md", isDir: false }}
            onReference={() => {}}
            onDownload={() => {}}
            onRenameRequest={() => {}}
            onMoveRequest={() => {}}
            onDeleteRequest={() => {}}
            onNewFile={() => {}}
            onNewFolder={() => {}}
          />
        </I18nextProvider>,
      ),
    );
    const menu = win.document.querySelector('[role="menu"]');
    const items = menu?.querySelectorAll("button");
    expect(menu?.querySelectorAll('[role="menuitem"]').length).toBe(items?.length);
    expect(win.document.activeElement).toBe(items?.[0]);
    act(() => menu?.dispatchEvent(new win.KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" })));
    expect(win.document.activeElement).toBe(items?.[1]);
  });

  // 批量菜单提供整组引用、移动与删除，打开菜单不能执行任一操作。
  test("多选菜单支持整组移动、引用与删除，打开菜单不触发操作", () => {
    const deleted: string[] = [];
    const moves: string[][] = [];
    let references = 0;
    act(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <FileTreeContextMenu
            state={{ x: 10, y: 10, path: "docs/a.md", isDir: false, paths: ["docs/a.md", "docs/b.md"] }}
            onReference={() => {
              references++;
            }}
            onDownload={() => {}}
            onRenameRequest={() => {}}
            onMoveRequest={(_path, paths) => moves.push(paths)}
            onDeleteRequest={(path) => deleted.push(path)}
            onNewFile={() => {}}
            onNewFolder={() => {}}
          />
        </I18nextProvider>,
      ),
    );
    const menu = win.document.querySelector('[role="menu"]');
    const items = menu?.querySelectorAll("button");
    expect(items?.length).toBe(3);
    expect(items?.[0]?.textContent).toBe(en.fileTree.contextMenu.reference);
    expect(items?.[1]?.textContent).toBe(en.fileTree.contextMenu.move);
    expect(items?.[2]?.textContent).toBe(en.fileTree.contextMenu.delete);
    expect(deleted).toEqual([]);
    expect(references).toBe(0);
    act(() => items?.[0]?.click());
    expect(references).toBe(1);
    expect(deleted).toEqual([]);
    expect(moves).toEqual([]);
    act(() => items?.[1]?.click());
    expect(moves).toEqual([["docs/a.md", "docs/b.md"]]);
    act(() => items?.[2]?.click());
    expect(deleted).toEqual(["docs/a.md"]);
  });
});
