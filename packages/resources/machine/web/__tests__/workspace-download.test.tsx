import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { act } from "react";
import {
  button,
  deferred,
  edit,
  fileSizes,
  render,
  setEnvironment,
  settle,
  startEditing,
  writes,
} from "./workspace-editing-fixture";

const threshold = 20 * 1024 * 1024;
const largeFileBytes = 100 * 1024 * 1024;
const downloadUrl = "https://storage.example.test/signed-download";
const requests: string[] = [];
const downloads: Array<{ href: string; name: string }> = [];
let prepare: (init: RequestInit) => Promise<Response>;
let restoreClick = () => {};

/** 大文件控制接口只返回已准备好的原始文件地址。 */
function prepared() {
  return Response.json({
    success: true,
    data: {
      downloadUrl,
      fileName: "原始文件.txt",
      size: largeFileBytes,
      expiresAt: "later",
    },
  });
}

beforeEach(() => {
  requests.length = 0;
  downloads.length = 0;
  prepare = async () => prepared();
  const fallback = globalThis.fetch;
  const fetchDownload = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith("/file-transfer-policy"))
      return Response.json({ success: true, data: { maxFileBytes: 1024 ** 3, uploadTimeoutMs: 600_000 } });
    if (url.endsWith("/file-downloads")) return prepare(init ?? {});
    if (url.endsWith("?mode=binary")) return new Response("saved file bytes", { headers: { "x-file-type": "binary" } });
    return fallback(input, init);
  };
  globalThis.fetch = Object.assign(fetchDownload, { preconnect: fallback.preconnect });
  const click = spyOn(window.HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    downloads.push({ href: this.href, name: this.download });
  });
  restoreClick = () => click.mockRestore();
});
afterEach(() => restoreClick());

/** 等待文件树将已知大小交给工作台，使用真实下载按钮发起请求。 */
async function openFile(path: string, size: number) {
  fileSizes[path] = size;
  render([path], path);
  await settle();
  await settle();
}

// 预览下载复用普通二进制入口，不能把预览响应当成下载结果。
test("preview downloads files at the threshold through the binary download API", async () => {
  await openFile("user/report #.txt", threshold);
  act(() => button("Download").click());
  await settle();
  expect(requests).toContain("/web/environments/env-1/fs/user/report%20%23.txt?mode=binary");
  expect(requests.some((url) => url.endsWith("/file-downloads"))).toBe(false);
  expect(downloads).toHaveLength(1);
  expect(downloads[0]?.href.startsWith("blob:")).toBe(true);
  expect(downloads[0]?.name).toBe("report #.txt");
});

// 超过阈值的预览下载必须走既有 S3 准备接口，并交给浏览器下载原始文件。
test("100MiB preview downloads use the same S3 preparation path as the file tree", async () => {
  await openFile("user/large.txt", largeFileBytes);
  act(() => button("Download").click());
  await settle();
  expect(requests).toContain("/web/environments/env-1/file-downloads");
  expect(requests.some((url) => url.endsWith("?mode=binary"))).toBe(false);
  expect(downloads).toEqual([{ href: downloadUrl, name: "原始文件.txt" }]);
});

// 编辑和预览下载同一份已保存文件，编辑器的未保存草稿不能被隐式提交。
test("preview and editor download the saved workspace file without saving a draft", async () => {
  await openFile("draft.txt", 8);
  act(() => button("Download").click());
  await settle();
  await startEditing();
  edit("unsaved draft");
  act(() => button("Download").click());
  await settle();
  expect(requests.filter((url) => url.endsWith("/fs/draft.txt?mode=binary"))).toHaveLength(2);
  expect(downloads).toHaveLength(2);
  expect(downloads.map((item) => item.name)).toEqual(["draft.txt", "draft.txt"]);
  expect(writes).toEqual([]);
});

// 准备失败后允许用户从原按钮重试，而不是跳转到错误响应页面。
test("failed preview download can be retried from the same button", async () => {
  let attempts = 0;
  prepare = async () =>
    ++attempts === 1
      ? Response.json({ error: { code: "SERVER_ERROR", message: "storage unavailable" } }, { status: 503 })
      : prepared();
  await openFile("large.txt", largeFileBytes);
  act(() => button("Download").click());
  await settle();
  expect(downloads).toEqual([]);
  expect(button("Download").disabled).toBe(false);
  act(() => button("Download").click());
  await settle();
  expect(attempts).toBe(2);
  expect(downloads).toHaveLength(1);
});

// 切换文件或环境必须取消旧准备请求，不能在新视图触发旧签名地址下载。
test.each(["file", "environment"])("switching %s cancels the pending preview download", async (kind) => {
  const response = deferred<Response>();
  let signal: AbortSignal | null | undefined;
  prepare = (init) => {
    signal = init.signal;
    return response.promise;
  };
  try {
    await openFile("large.txt", largeFileBytes);
    act(() => button("Download").click());
    await settle();
    expect(button("Download").disabled).toBe(true);
    if (kind === "environment") setEnvironment("env-2");
    render(["large.txt", "other.txt"], kind === "file" ? "other.txt" : "large.txt");
    await settle();
    expect(signal?.aborted).toBe(true);
  } finally {
    response.resolve(prepared());
    await settle();
  }
  expect(downloads).toEqual([]);
});
