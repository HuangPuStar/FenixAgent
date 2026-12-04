import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { UI_COMPONENTS_NS, uiComponentsResources } from "@fenix/ui-components/i18n";
import { initializeHappyDomWindow } from "@fenix/ui-components/testing";
import { Window } from "happy-dom";
import { createInstance } from "i18next";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import * as fileEvents from "../api/file-events";
import { fsApi } from "../api/fs";
import { FileTreeTab } from "../components/FileTreeTab";
import { MACHINE_NS, machineResources } from "../i18n";

const win = initializeHappyDomWindow(new Window({ url: "https://localhost" }));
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
  "MutationObserver",
  "ResizeObserver",
  "customElements",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
  "XMLHttpRequest",
  "fetch",
];
const originals = new Map(keys.map((key) => [key, globals[key]]));
const i18n = createInstance();
await i18n.init({
  lng: "zh",
  initAsync: false,
  resources: { zh: { [MACHINE_NS]: machineResources.zh, [UI_COMPONENTS_NS]: uiComponentsResources.zh } },
});

/** 只替代网络边界，保留真实文件树入口、上传状态和取消信号传递。 */
class UploadRequest {
  static requests: UploadRequest[] = [];
  upload: { onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
  status = 200;
  responseText = JSON.stringify({ success: true, data: { files: [] } });
  onload?: () => void;
  onabort?: () => void;
  aborted = false;
  open() {}
  setRequestHeader() {}
  send() {
    UploadRequest.requests.push(this);
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
  progress(percent: number) {
    this.upload.onprogress?.({ lengthComputable: true, loaded: percent, total: 100 });
  }
}

const treeSpy = spyOn(fsApi, "tree");
const eventsSpy = spyOn(fileEvents, "openFileEventsConnection");
let root: Root;
let host: HTMLElement;
let saved: ReturnType<typeof Promise.withResolvers<Response>>;
let initialized: Promise<Response> | undefined;
const completeSignals: Array<AbortSignal | null | undefined> = [];

beforeEach(async () => {
  const browser = win as unknown as Record<string, unknown>;
  for (const key of keys) globals[key] = browser[key];
  Object.assign(globals, {
    window: win,
    document: win.document,
    navigator: win.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
    XMLHttpRequest: UploadRequest,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/file-transfer-policy"))
        return Response.json({ success: true, data: { maxFileBytes: 1024 ** 3, uploadTimeoutMs: 600_000 } });
      if (url.endsWith("/file-uploads"))
        return (
          initialized ??
          Response.json({
            success: true,
            data: { uploadId: "upload", uploadUrl: "https://storage.test/put", expiresAt: "later" },
          })
        );
      if (url.endsWith("/complete")) {
        completeSignals.push(init?.signal);
        return saved.promise;
      }
      throw new Error(`Unexpected request: ${url}`);
    },
  });
  globals.requestAnimationFrame = win.requestAnimationFrame.bind(win);
  globals.cancelAnimationFrame = win.cancelAnimationFrame.bind(win);
  Object.defineProperty(win.HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 320 });
  UploadRequest.requests = [];
  completeSignals.length = 0;
  initialized = undefined;
  saved = Promise.withResolvers<Response>();
  treeSpy.mockReset().mockResolvedValue({ success: true, data: { paths: [] } });
  eventsSpy.mockReset().mockReturnValue({ isOpen: () => true, close: () => {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <I18nextProvider i18n={i18n}>
        <FileTreeTab
          envId="environment"
          onPreviewFile={() => {}}
          onReferenceFile={() => {}}
          onFilesChanged={() => {}}
        />
      </I18nextProvider>,
    ),
  );
});
afterEach(async () => {
  await act(async () => {
    saved.resolve(Response.json({ success: true, data: { files: [] } }));
    root.unmount();
  });
  host.remove();
});
afterAll(() => {
  treeSpy.mockRestore();
  eventsSpy.mockRestore();
  for (const [key, value] of originals) {
    if (value === undefined) delete globals[key];
    else globals[key] = value;
  }
});

/** 从真实进度行查找用户可见的取消入口。 */
function cancelButton(): HTMLButtonElement | undefined {
  return Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "取消");
}

/** 从分区上传按钮和文件选择事件进入生产上传流程，大文件仅替换大小元数据。 */
async function chooseFiles(targetDir = "", large = true, count = 1) {
  const upload = host.querySelector<HTMLButtonElement>(
    `[data-upload-target="${targetDir}"] button[aria-label="${uiComponentsResources.zh.fileTree.upload}"]`,
  );
  if (!upload) throw new Error("Upload entry missing");
  const input = host.querySelector<HTMLInputElement>('input[type="file"]');
  if (!input) throw new Error("File input missing");
  await act(async () => {
    upload.click();
    Object.defineProperty(input, "files", {
      configurable: true,
      value: Array.from({ length: count }, (_, index) =>
        Object.defineProperty(new File(["content"], `dataset-${index}.bin`), "size", {
          value: large ? 100 * 1024 ** 2 : 7,
        }),
      ),
    });
    input.dispatchEvent(new win.Event("change", { bubbles: true }));
  });
}

// 两个分区都必须能取消当前 OSS PUT，停止剩余批次；取消后可重新上传且迟到事件不得触发落盘。
test.each(["", "user"])("分区 %s 在进度 22% 取消上传后可重试", async (targetDir) => {
  await chooseFiles(targetDir, true, 2);
  const put = UploadRequest.requests[0];
  act(() => put.progress(44));
  expect(host.textContent).toContain("正在上传 22%");
  const cancel = cancelButton();
  expect(cancel).toBeDefined();
  expect(cancel?.closest("[data-upload-target]")?.getAttribute("data-upload-target")).toBe(targetDir);
  await act(async () => cancel?.click());
  expect(put.aborted).toBe(true);
  expect(host.querySelector('[role="progressbar"]')).toBeNull();
  await act(async () => {
    put.progress(100);
    put.onload?.();
  });
  expect(completeSignals).toHaveLength(0);
  expect(UploadRequest.requests).toHaveLength(1);
  expect(treeSpy).toHaveBeenCalledTimes(1);
  await chooseFiles(targetDir);
  expect(UploadRequest.requests).toHaveLength(2);
  await act(async () => {
    UploadRequest.requests[1].onload?.();
    saved.resolve(Response.json({ success: true, data: { files: [] } }));
  });
  expect(completeSignals).toHaveLength(1);
  expect(treeSpy).toHaveBeenCalledTimes(2);
  expect(host.querySelector('[role="progressbar"]')).toBeNull();
});

// 发送完成或 PUT 响应均须同步关闭取消门禁，保留的旧按钮不能中断已经进入的保存请求。
test.each([
  ["有最终进度", true],
  ["无最终进度", false],
] as const)("保存阶段不可取消：%s", async (_name, finalProgress) => {
  await chooseFiles();
  const put = UploadRequest.requests[0];
  const retained = cancelButton();
  expect(retained).toBeDefined();
  if (finalProgress) {
    act(() => {
      put.progress(100);
      retained?.click();
    });
    expect(cancelButton()).toBeUndefined();
    expect(put.aborted).toBe(false);
  }
  await act(async () => {
    put.onload?.();
    await Promise.resolve();
    retained?.click();
  });
  expect(host.textContent).toContain("正在保存文件");
  expect(cancelButton()).toBeUndefined();
  act(() => retained?.click());
  expect(completeSignals).toHaveLength(1);
  expect(completeSignals[0]?.aborted).toBe(false);
  await act(async () => saved.resolve(Response.json({ success: true, data: { files: [] } })));
  expect(treeSpy).toHaveBeenCalledTimes(2);
});

// 小文件沿用原通道，不展示本次只适用于浏览器到 OSS 的取消入口。
test("普通小文件上传不提供 OSS 取消入口", async () => {
  await chooseFiles("", false);
  act(() => UploadRequest.requests[0].progress(22));
  expect(host.textContent).toContain("正在上传 22%");
  expect(cancelButton()).toBeUndefined();
  await act(async () => UploadRequest.requests[0].onload?.());
  expect(treeSpy).toHaveBeenCalledTimes(2);
});

// 签名准备期间尚未开始 PUT，不能把通用上传状态误当作允许取消的 OSS 传输阶段。
test("签名准备完成后才开放取消", async () => {
  const preparing = Promise.withResolvers<Response>();
  initialized = preparing.promise;
  await chooseFiles();
  expect(cancelButton()).toBeUndefined();
  expect(UploadRequest.requests).toHaveLength(0);
  await act(async () =>
    preparing.resolve(
      Response.json({
        success: true,
        data: { uploadId: "upload", uploadUrl: "https://storage.test/put", expiresAt: "later" },
      }),
    ),
  );
  expect(cancelButton()).toBeDefined();
  await act(async () => cancelButton()?.click());
  expect(UploadRequest.requests[0].aborted).toBe(true);
  expect(completeSignals).toHaveLength(0);
});
