import { afterAll, afterEach, expect, test } from "bun:test";
import { initializeHappyDomWindow } from "@fenix/ui-components/testing";
import { Window } from "happy-dom";
import { createInstance } from "i18next";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import type { PreviewFetch } from "../components/preview/preview-source";
import en from "../i18n/locales/en/uiComponents.json";
import { UI_COMPONENTS_NS } from "../i18n/namespace";

const win = initializeHappyDomWindow(new Window());
const globals = globalThis as Record<string, unknown>;
const keys = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "CustomEvent",
  "customElements",
  "IS_REACT_ACT_ENVIRONMENT",
];
const saved = new Map(keys.map((key) => [key, globals[key]]));
for (const key of keys)
  globals[key] =
    key === "IS_REACT_ACT_ENVIRONMENT"
      ? true
      : key === "window"
        ? win
        : (win as unknown as Record<string, unknown>)[key];
const { FileViewerPreview } = await import("../components/preview/FileViewerPreview");
const i18n = createInstance();
void i18n.init({
  lng: "en",
  initAsync: false,
  defaultNS: UI_COMPONENTS_NS,
  resources: { en: { [UI_COMPONENTS_NS]: en } },
});
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  win.document.body.replaceChildren();
});
afterAll(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete globals[key];
    else globals[key] = value;
  }
});

async function mount(
  filePath = "user/report.html",
  fetchPreview: PreviewFetch = async () => new Response("<h1>report</h1>"),
  onQuoteSelection?: Parameters<typeof FileViewerPreview>[0]["onQuoteSelection"],
  download: { onDownload: (path: string) => void; downloadPending?: boolean } = { onDownload: () => {} },
) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const buildPreviewUrl = () => "/preview/report?preview=true";
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={i18n}>
        <FileViewerPreview
          envId="env-1"
          filePath={filePath}
          buildPreviewUrl={buildPreviewUrl}
          fetchPreview={fetchPreview}
          toolbarActions={<button type="button">Edit</button>}
          onQuoteSelection={onQuoteSelection}
          {...download}
        />
      </I18nextProvider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return host;
}

// 下载由宿主提供，不能把预览源地址直接当作下载链接。
test("preview toolbar delegates download to the host instead of navigating to the preview URL", async () => {
  const downloads: string[] = [];
  const host = await mount("user/report.html", undefined, undefined, { onDownload: (path) => downloads.push(path) });
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="Download"]');
  expect(button).not.toBeNull();
  expect(host.querySelector("a[download]")).toBeNull();
  act(() => button?.click());
  expect(downloads).toEqual(["user/report.html"]);
  expect(button?.textContent).toBe("");
  expect(button?.parentElement?.textContent).toBe("Edit");
});

// 下载准备期间按钮不可重复触发，读屏可识别忙碌状态。
test("preview download is disabled while the host prepares the file", async () => {
  let downloads = 0;
  const host = await mount("user/report.html", undefined, undefined, {
    onDownload: () => downloads++,
    downloadPending: true,
  });
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="Download"]');
  expect(button?.disabled).toBe(true);
  expect(button?.getAttribute("aria-busy")).toBe("true");
  act(() => button?.click());
  expect(downloads).toBe(0);
});

// 不支持预览的文件也只能从宿主下载，第三方兜底区不能残留直连预览地址的下载链接。
test("unsupported files use the host download without an alternate preview URL link", async () => {
  const downloads: string[] = [];
  const host = await mount("user/archive.bin", undefined, undefined, { onDownload: (path) => downloads.push(path) });
  expect(host.textContent).toContain(en.fileTree.preview.messages.unsupportedTitle);
  expect(host.querySelector("a[download]")).toBeNull();
  act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Download"]')?.click());
  expect(downloads).toEqual(["user/archive.bin"]);
});

// 加载错误是界面提示，不能作为文件原文添加到对话。
test("preview error messages keep their native context menu", async () => {
  const host = await mount(
    "probe.txt",
    async () => new Response("", { status: 503 }),
    () => {},
  );
  const message = host.querySelector('[role="alert"] span');
  if (!message) throw new Error("Expected preview load error");
  const range = document.createRange();
  range.selectNodeContents(message);
  document.getSelection()?.removeAllRanges();
  document.getSelection()?.addRange(range);
  const event = new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  act(() => message.dispatchEvent(event));
  expect(event.defaultPrevented).toBe(false);
  expect(document.querySelector('[data-selection-action="quote"]')).toBeNull();
});

// 文档预览的渲染/源码标签不是文件正文。
test("document preview tabs cannot be quoted as file contents", async () => {
  const host = await mount(
    "note.md",
    async () => new Response("# Title\n\nBody"),
    () => {},
  );
  const tab = host.querySelector('[role="tab"]');
  if (!tab) throw new Error("Expected document preview tabs");
  const range = document.createRange();
  range.selectNodeContents(tab);
  document.getSelection()?.removeAllRanges();
  document.getSelection()?.addRange(range);
  const event = new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  act(() => tab.dispatchEvent(event));
  expect(event.defaultPrevented).toBe(false);
});

// 刷新使旧正文快照失效，必须先撤销待确认的引用。
test("preview Refresh cancels the pending file selection", async () => {
  const received: unknown[] = [];
  const host = await mount(
    "note.md",
    async () => new Response("# Heading\n\nBody"),
    (selection) => received.push(selection),
  );
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')?.click());
  expect(received).toEqual([null]);
});

// 全屏只扩展页面内区域，退出不能重建 HTML iframe，避免丢失预览位置和内部状态。
test("preview expands inside the page and Escape preserves the same preview iframe", async () => {
  const host = await mount();
  const frame = host.querySelector("iframe");
  expect(frame).not.toBeNull();
  const expand = host.querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]');
  expect(expand).not.toBeNull();
  expect(expand?.textContent).toBe("");
  act(() => expand?.click());
  expect(host.querySelector(".fixed.inset-0")).not.toBeNull();
  expect(host.querySelector('button[aria-label="Exit fullscreen"]')).not.toBeNull();
  expect(document.fullscreenElement).toBeFalsy();
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "alertdialog");
  document.body.append(dialog);
  act(() =>
    expand?.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as KeyboardEvent,
    ),
  );
  expect(Boolean(host.querySelector(".fixed.inset-0"))).toBe(true);
  dialog.remove();
  expand?.addEventListener("keydown", (event) => event.stopPropagation());
  act(() =>
    expand?.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as KeyboardEvent,
    ),
  );
  expect(host.querySelector(".fixed.inset-0")).toBeNull();
  expect(host.querySelector("iframe")).toBe(frame);
});

// 预览刷新必须重新读取当前文件，且不能把用户退出全屏或丢掉模式切换操作。
test("preview Refresh reloads the current file while retaining fullscreen and host actions", async () => {
  const host = await mount();
  act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')?.click());
  const refresh = host.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]');
  expect(Boolean(refresh)).toBe(true);
  await act(async () => {
    refresh?.click();
    await Bun.sleep(20);
  });
  expect(host.querySelector("iframe")?.getAttribute("src")).toBe("/preview/report?preview=true&retry=1");
  expect(Boolean(host.querySelector(".fixed.inset-0"))).toBe(true);
  expect(host.querySelector('button[aria-label="Download"]')?.parentElement?.textContent).toBe("Edit");
});

// 连续刷新时，即使取数适配器在取消后仍回包，旧响应也不能覆盖最新文件内容。
test("preview Refresh ignores an older read that completes after the latest read", async () => {
  const replies: ((response: Response) => void)[] = [];
  const host = await mount("note.tex", () => new Promise((resolve) => replies.push(resolve)));
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')?.click());
  expect(replies.length).toBe(2);
  await act(async () => {
    replies[1]?.(new Response("\\section{Latest preview}"));
  });
  for (let index = 0; index < 50 && !host.textContent?.includes("Latest preview"); index++)
    await act(async () => {
      await Bun.sleep(10);
    });
  expect(host.textContent).toContain("Latest preview");
  await act(async () => {
    replies[0]?.(new Response("\\section{Outdated preview}"));
    await Bun.sleep(30);
  });
  expect(host.textContent).toContain("Latest preview");
  expect(host.textContent).not.toContain("Outdated preview");
});
