import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "../api/fs";

const originalFetch = globalThis.fetch;
const originalXhr = globalThis.XMLHttpRequest;
const threshold = 20 * 1024 * 1024;
const requests: Array<{ url: string; body: unknown; signal?: AbortSignal | null; opId: string | null }> = [];
let initialize: (() => Promise<Response>) | undefined;
let complete: (() => Promise<Response>) | undefined;

/** 仅替代浏览器传输边界，进度与完成时机由测试分别驱动。 */
class TransferXhr {
  static requests: TransferXhr[] = [];
  upload: { onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};
  status = 200;
  responseText = JSON.stringify({ success: true, data: { files: [] } });
  timeout = 0;
  withCredentials = false;
  method = "";
  url = "";
  body?: Document | XMLHttpRequestBodyInit | null;
  headers: Record<string, string> = {};
  onload?: () => void;
  onabort?: () => void;
  onerror?: () => void;
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(key: string, value: string) {
    this.headers[key] = value;
  }
  send(body?: Document | XMLHttpRequestBodyInit | null) {
    this.body = body;
    TransferXhr.requests.push(this);
  }
  abort() {
    this.onabort?.();
  }
  progress(percent: number) {
    this.upload.onprogress?.({ lengthComputable: true, loaded: percent, total: 100 });
  }
}

/** 文件传输测试无需分配真实大文件，只读取 File 的大小元数据。 */
function file(size: number, name = "dataset.bin"): File {
  return Object.defineProperty(new File(["content"], name), "size", { value: size });
}

/** 等待控制接口解包，以观察真实上传流程的下一个网络阶段。 */
async function flush() {
  for (let i = 0; i < 36; i++) await Promise.resolve();
}

beforeEach(() => {
  requests.length = 0;
  TransferXhr.requests = [];
  initialize = undefined;
  complete = undefined;
  globalThis.XMLHttpRequest = TransferXhr as unknown as typeof XMLHttpRequest;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/file-transfer-policy"))
      return Response.json({ success: true, data: { maxFileBytes: 1024 ** 3, uploadTimeoutMs: 600_000 } });
    const url = String(input);
    requests.push({
      url,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
      signal: init?.signal,
      opId: new Headers(init?.headers).get("x-file-op-id"),
    });
    if (url.endsWith("/file-uploads"))
      return initialize
        ? initialize()
        : Response.json({
            success: true,
            data: {
              uploadId: "upload-id",
              uploadUrl: "https://storage.test/upload?signed=private",
              expiresAt: "later",
            },
          });
    if (url.endsWith("/complete"))
      return complete
        ? complete()
        : Response.json({
            success: true,
            data: {
              files: [{ name: "dataset.bin", path: "user/folder/dataset.bin", size: threshold + 1, version: "v1" }],
            },
          });
    return Response.json({ success: true, data: { files: [] } });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.XMLHttpRequest = originalXhr;
});

// 阈值边界必须保留现有小文件链路，超过一个字节才走独立 S3 对象。
test("20MiB 使用原上传，20MiB 加 1 字节使用 S3 PUT", async () => {
  await fs.uploadFiles("env #", [file(threshold)]);
  expect(requests[0]?.url).toBe("/web/environments/env%20%23/fs/");
  const large = file(threshold + 1);
  const pending = fs.uploadFiles("env #", [large], {
    targetDir: "user",
    relativePaths: ["folder/dataset.bin"],
    opId: "retry-operation",
  });
  await flush();
  expect(requests[1]).toMatchObject({ url: "/web/environments/env%20%23/file-uploads", body: { size: threshold + 1 } });
  const put = TransferXhr.requests[0];
  expect(put?.method).toBe("PUT");
  expect(put?.body).toBe(large);
  expect(put?.withCredentials).toBe(false);
  expect(put?.headers).toEqual({});
  put?.onload?.();
  expect((await pending).files[0]?.version).toBe("v1");
  expect(requests[2]).toMatchObject({
    url: "/web/environments/env%20%23/file-uploads/upload-id/complete",
    body: { path: "user/folder/dataset.bin", size: threshold + 1 },
    opId: "retry-operation",
  });
});

// 聊天也必须共用分批入口，避免多个小文件合计突破原 HTTP/WS 正文预算。
test("聊天普通附件按 20MiB 顺序分批并汇总结果", async () => {
  const names: string[][] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/file-transfer-policy"))
      return Response.json({ success: true, data: { maxFileBytes: 1024 ** 3, uploadTimeoutMs: 600_000 } });
    const form = init?.body as FormData;
    const files = form.getAll("files") as File[];
    names.push(files.map((item) => item.name));
    return Response.json({
      success: true,
      data: { files: files.map((item) => ({ name: item.name, path: `user/${item.name}`, size: item.size })) },
    });
  }) as typeof fetch;
  const result = await fs.uploadChatFiles("env", [file(threshold, "a.bin"), file(1, "b.bin")]);
  expect(names).toEqual([["a.bin"], ["b.bin"]]);
  expect(result.files.map((item) => item.path)).toEqual(["user/a.bin", "user/b.bin"]);
});

// 浏览器发送 100% 只表示字节发出，必须先确认 PUT 成功，再等待 complete 落盘。
test("S3 进度保持 0 至 100，PUT 响应前不 complete，落盘前不成功", async () => {
  const saved = Promise.withResolvers<Response>();
  complete = () => saved.promise;
  const progress: number[] = [];
  const saving: boolean[] = [];
  let succeeded = false;
  const pending = fs
    .uploadFiles("env", [file(threshold + 1)], {
      onProgress: (percent) => progress.push(percent),
      onSaving: (value) => saving.push(value),
    })
    .then(() => {
      succeeded = true;
    });
  await flush();
  TransferXhr.requests[0]?.progress(42);
  TransferXhr.requests[0]?.progress(99.6);
  expect(progress).toEqual([42, 99]);
  expect(saving.at(-1)).toBe(false);
  TransferXhr.requests[0]?.progress(100);
  await flush();
  expect(progress).toEqual([42, 99, 100]);
  expect(requests.some((item) => item.url.endsWith("/complete"))).toBe(false);
  TransferXhr.requests[0]?.onload?.();
  await flush();
  expect(requests.some((item) => item.url.endsWith("/complete"))).toBe(true);
  expect(succeeded).toBe(false);
  saved.resolve(Response.json({ success: true, data: { files: [] } }));
  await pending;
  expect(succeeded).toBe(true);
});

// PUT 失败后不得通知执行端导入，错误不得带出签名 URL。
test("S3 PUT 失败不 complete 且不泄露签名地址", async () => {
  const pending = fs.uploadFiles("env", [file(threshold + 1)]);
  await flush();
  const put = TransferXhr.requests[0];
  if (put) {
    put.status = 403;
    put.responseText = "https://storage.test/upload?signed=private";
    put.onload?.();
  }
  await expect(pending).rejects.toMatchObject({
    code: "TRANSFER_HTTP_ERROR",
    message: "",
    data: { completedFiles: [], failedFile: "dataset.bin", remainingFiles: [] },
  });
  expect(requests).toHaveLength(1);
});

// PUT 在途取消后即使旧 onload/onprogress 到达，也不能发起 complete 或通知新任务。
test("取消 S3 PUT 后忽略迟到完成和进度", async () => {
  const controller = new AbortController();
  const progress: number[] = [];
  const pending = fs.uploadFiles("env", [file(threshold + 1)], {
    signal: controller.signal,
    onProgress: (percent) => progress.push(percent),
  });
  await flush();
  controller.abort();
  TransferXhr.requests[0]?.progress(100);
  TransferXhr.requests[0]?.onload?.();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(requests).toHaveLength(1);
  expect(progress).toEqual([]);
});

// 初始化请求取消后返回的旧 URL 不能再启动对象上传。
test("初始化取消后不 PUT，预先取消不发控制请求", async () => {
  const initialized = Promise.withResolvers<Response>();
  initialize = () => initialized.promise;
  const controller = new AbortController();
  const pending = fs.uploadFiles("env", [file(threshold + 1)], { signal: controller.signal });
  await flush();
  controller.abort();
  initialized.resolve(
    Response.json({
      success: true,
      data: { uploadId: "old", uploadUrl: "https://storage.test/old", expiresAt: "later" },
    }),
  );
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(TransferXhr.requests).toHaveLength(0);
  await expect(fs.uploadFiles("other", [file(threshold + 1)], { signal: controller.signal })).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(requests).toHaveLength(1);
});

// 大文件只允许新建，显式覆盖与超上限须在上传对象之前失败。
test("大文件拒绝显式覆盖并在 1GiB 上限处校验", async () => {
  await expect(fs.uploadFiles("env", [file(threshold + 1)], { overwrite: true })).rejects.toMatchObject({
    code: "large_file_overwrite",
  });
  await expect(fs.uploadFiles("env", [file(1024 * 1024 * 1024 + 1)])).rejects.toMatchObject({
    code: "payload_too_large",
  });
  expect(requests).toHaveLength(0);
  const pending = fs.uploadFiles("env", [file(1024 * 1024 * 1024)]);
  await flush();
  TransferXhr.requests[0]?.onload?.();
  await pending;
  expect(requests).toHaveLength(2);
});

// 大文件应只请求准备接口，签名 URL 交给原生下载，禁止把整个响应读成 Blob。
test("大文件通过原生链接下载，未知大小先读取父目录元数据", async () => {
  const originalDocument = globalThis.document;
  const downloads: Array<{ href: string; download: string }> = [];
  const urls: string[] = [];
  const anchor = {
    href: "",
    download: "",
    remove() {},
    click() {
      downloads.push({ href: this.href, download: this.download });
    },
  };
  globalThis.document = { createElement: () => anchor, body: { appendChild() {} } } as unknown as Document;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/file-transfer-policy"))
      return Response.json({ success: true, data: { maxFileBytes: 1024 ** 3, uploadTimeoutMs: 600_000 } });
    const url = String(input);
    urls.push(url);
    if (url.includes("/fs?"))
      return Response.json({
        success: true,
        data: {
          entries: [
            { name: "data #.bin", path: "folder/data #.bin", type: "file", size: threshold + 1, modifiedAt: 0 },
          ],
        },
      });
    expect(init?.body).toBe(JSON.stringify({ path: "folder/data #.bin" }));
    return Response.json({
      success: true,
      data: {
        downloadUrl: "https://storage.test/download?signed=private",
        fileName: "data #.bin",
        size: threshold + 1,
        expiresAt: "later",
      },
    });
  }) as typeof fetch;
  try {
    expect(await fs.startWorkspaceDownload("env #", "folder/data #.bin", false)).toBe("native");
    expect(urls).toEqual(["/web/environments/env%20%23/fs?path=folder", "/web/environments/env%20%23/file-downloads"]);
    expect(downloads).toEqual([{ href: "https://storage.test/download?signed=private", download: "data #.bin" }]);
  } finally {
    globalThis.document = originalDocument;
  }
});

// 切环境取消准备后返回的下载链接不得触发浏览器下载。
test("下载准备取消后忽略迟到签名地址", async () => {
  const response = Promise.withResolvers<Response>();
  globalThis.fetch = (() => response.promise) as unknown as typeof fetch;
  const controller = new AbortController();
  const pending = fs.startWorkspaceDownload("env", "dataset.bin", false, controller.signal, threshold + 1);
  controller.abort();
  response.resolve(
    Response.json({
      success: true,
      data: {
        downloadUrl: "https://storage.test/late",
        fileName: "dataset.bin",
        size: threshold + 1,
        expiresAt: "later",
      },
    }),
  );
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
});

// 分批不能破坏现有覆盖条件索引，后批失败仍须报告此前成功和未执行路径。
test("小文件分批保留覆盖条件与部分完成明细", async () => {
  const forms: FormData[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/file-transfer-policy"))
      return Response.json({ success: true, data: { maxFileBytes: 1024 ** 3, uploadTimeoutMs: 600_000 } });
    forms.push(init?.body as FormData);
    if (forms.length === 1)
      return Response.json({
        success: true,
        data: { files: [{ name: "a.bin", path: "user/a.bin", size: threshold }] },
      });
    return Response.json(
      {
        success: false,
        error: { code: "version_conflict", message: "changed" },
        data: { completedFiles: [], failedFile: "user/b.bin", remainingFiles: ["user/c.bin"] },
      },
      { status: 409 },
    );
  }) as typeof fetch;
  await expect(
    fs.uploadFiles(
      "env",
      [file(threshold, "a.bin"), file(threshold - 1, "b.bin"), file(1, "c.bin"), file(1, "d.bin")],
      {
        targetDir: "user",
        overwrite: true,
        fileConditions: [
          { expectedVersion: "a" },
          { expectedVersion: "b" },
          { expectedVersion: "c" },
          { expectedVersion: "d" },
        ],
      },
    ),
  ).rejects.toMatchObject({
    code: "version_conflict",
    data: {
      completedFiles: [{ name: "a.bin", path: "user/a.bin", size: threshold }],
      failedFile: "user/b.bin",
      remainingFiles: ["user/c.bin", "user/d.bin"],
    },
  });
  expect(forms.map((form) => JSON.parse(String(form.get("fileConditions"))))).toEqual([
    [{ expectedVersion: "a" }],
    [{ expectedVersion: "b" }, { expectedVersion: "c" }],
  ]);
});

// 真实 fetch 会在取消时拒绝；对外仍须保持 AbortError 语义，不能误报网络失败。
test("控制请求中止时保留取消错误语义", async () => {
  const controller = new AbortController();
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    })) as typeof fetch;
  const pending = fs.uploadFiles("env", [file(threshold + 1)], { signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
});

// 下载准备控制请求被取消时仍属取消，不能把旧任务当作可重试的网络错误。
test("下载控制请求中止时保留取消错误语义", async () => {
  const controller = new AbortController();
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    })) as typeof fetch;
  const pending = fs.startWorkspaceDownload("env", "data.bin", false, controller.signal, threshold + 1);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
});

// 小文件与目录 ZIP 仍沿用原二进制接口，不经过 S3 导出。
test("小文件与目录 ZIP 保留 Blob 下载", async () => {
  const originalDocument = globalThis.document;
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const downloaded: string[] = [];
  const urls: string[] = [];
  const revoked: string[] = [];
  const anchor = {
    href: "",
    download: "",
    remove() {},
    click() {
      downloaded.push(this.download);
    },
  };
  globalThis.document = { createElement: () => anchor, body: { appendChild() {} } } as unknown as Document;
  URL.createObjectURL = () => "blob:workspace-file";
  URL.revokeObjectURL = (url) => {
    revoked.push(url);
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return new Response("content", { headers: { "x-file-type": "binary" } });
  }) as typeof fetch;
  try {
    expect(await fs.startWorkspaceDownload("env", "small #.txt", false, undefined, threshold)).toBe("blob");
    expect(await fs.startWorkspaceDownload("env", "folder", true, undefined, threshold + 1)).toBe("blob");
    expect(urls).toEqual([
      "/web/environments/env/fs/small%20%23.txt?mode=binary",
      "/web/environments/env/fs/download-zip?path=folder",
    ]);
    expect(downloaded).toEqual(["small #.txt", "folder.zip"]);
    expect(revoked).toEqual(["blob:workspace-file", "blob:workspace-file"]);
  } finally {
    globalThis.document = originalDocument;
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

// S3 独占批没有服务端明细时，仍能把失败文件与此前成功、后续未执行准确关联。
test("小文件批成功后大文件失败保留完整上传结果", async () => {
  const urls: string[] = [];
  const uploaded = { name: "a.bin", path: "user/folder/a.bin", size: threshold };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/file-transfer-policy"))
      return Response.json({ success: true, data: { maxFileBytes: 1024 ** 3, uploadTimeoutMs: 600_000 } });
    const url = String(input);
    urls.push(url);
    return url.endsWith("/file-uploads")
      ? Response.json({
          success: true,
          data: { uploadId: "upload", uploadUrl: "https://storage.test/upload", expiresAt: "later" },
        })
      : Response.json({ success: true, data: { files: [uploaded] } });
  }) as typeof fetch;
  const pending = fs.uploadFiles("env", [file(threshold, "a.bin"), file(threshold + 1, "b.bin"), file(1, "c.bin")], {
    targetDir: "user",
    relativePaths: ["folder/a.bin", "folder/b.bin", "folder/c.bin"],
  });
  await flush();
  const put = TransferXhr.requests[0];
  if (!put) throw new Error("Missing S3 PUT");
  put.status = 503;
  put.onload?.();
  await expect(pending).rejects.toMatchObject({
    code: "TRANSFER_HTTP_ERROR",
    data: { completedFiles: [uploaded], failedFile: "user/folder/b.bin", remainingFiles: ["user/folder/c.bin"] },
  });
  expect(urls).toEqual(["/web/environments/env/fs/user", "/web/environments/env/file-uploads"]);
});
