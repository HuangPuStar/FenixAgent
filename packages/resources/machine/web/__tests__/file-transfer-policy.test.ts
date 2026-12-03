import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { uploadFiles } from "../api/fs";

const originalFetch = globalThis.fetch;
const originalXhr = globalThis.XMLHttpRequest;
const threshold = 20 * 1024 * 1024;
let policy = { maxFileBytes: 2 * 1024 ** 3, uploadTimeoutMs: 1000 };
let initialize: (() => Promise<Response>) | undefined;
const urls: string[] = [];

/** 仅替换浏览器传输边界，保留真实分批和请求解包。 */
class TransferXhr {
  static requests: TransferXhr[] = [];
  upload = {};
  status = 200;
  timeout = 0;
  aborted = false;
  onload?: () => void;
  onabort?: () => void;
  open() {}
  send() {
    TransferXhr.requests.push(this);
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
}

/** 大文件只伪造元数据，避免测试分配 GiB 内存。 */
function file(size = threshold + 1, name = "dataset.bin"): File {
  return Object.defineProperty(new File(["x"], name), "size", { value: size });
}

/** 等待请求解包进入下一个传输阶段。 */
async function flush() {
  for (let i = 0; i < 24; i++) await Promise.resolve();
}

beforeEach(() => {
  jest.useFakeTimers();
  urls.length = 0;
  TransferXhr.requests = [];
  initialize = undefined;
  policy = { maxFileBytes: 2 * 1024 ** 3, uploadTimeoutMs: 1000 };
  globalThis.XMLHttpRequest = TransferXhr as unknown as typeof XMLHttpRequest;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (url.endsWith("/file-transfer-policy")) return Response.json({ success: true, data: { ...policy } });
    if (url.endsWith("/file-uploads"))
      return initialize
        ? initialize()
        : Response.json({ success: true, data: { uploadId: "upload", uploadUrl: "https://storage.test/put" } });
    return Response.json({
      success: true,
      data: { files: [{ name: "dataset.bin", path: "dataset.bin", size: threshold + 1 }] },
    });
  }) as typeof fetch;
});
afterEach(() => {
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
  globalThis.XMLHttpRequest = originalXhr;
});

// 前后两阶段各未超时，即使合计超过一个阶段的额度，也应沿用原行为完成。
test("初始化与 PUT 分别计时，不引入整次上传总截止", async () => {
  const ready = Promise.withResolvers<Response>();
  initialize = () => ready.promise;
  const pending = uploadFiles("env", [file()]).catch((error: unknown) => error);
  await flush();
  jest.advanceTimersByTime(700);
  ready.resolve(Response.json({ success: true, data: { uploadId: "upload", uploadUrl: "https://storage.test/put" } }));
  await flush();
  expect(TransferXhr.requests[0]?.timeout).toBe(1000);
  jest.advanceTimersByTime(700);
  expect(TransferXhr.requests[0]?.aborted).toBe(false);
  TransferXhr.requests[0]?.onload?.();
  expect(await pending).toHaveProperty("files");
});

// 每次操作只取一次当前配置，超过额度的任一文件都必须在正文发送前拒绝。
test("按当前配置检查全部文件并拒绝超限的小文件", async () => {
  policy.maxFileBytes = 4;
  await expect(uploadFiles("env #", [file(1, "small"), file(5, "large")])).rejects.toMatchObject({
    code: "payload_too_large",
  });
  expect(urls).toEqual(["/web/environments/env%20%23/file-transfer-policy"]);
  expect(TransferXhr.requests).toHaveLength(0);
});

// 未来提高服务端与执行端上限时，统一客户端不能继续拦在旧的 1GiB。
test("接受配置允许的超过 1GiB 文件", async () => {
  const pending = uploadFiles("env", [file(1024 ** 3 + 1)]);
  await flush();
  TransferXhr.requests[0]?.onload?.();
  await pending;
  expect(urls.filter((url) => url.endsWith("/file-transfer-policy"))).toHaveLength(1);
  expect(urls.at(-1)).toEndWith("/complete");
});

// 配置请求失败尚未发送正文，沿用现有明细明确零完成，不能假装已经开始上传。
test("读取配置失败时保留明确的零完成结果", async () => {
  globalThis.fetch = (async () =>
    Response.json({ error: { code: "SERVER_ERROR", message: "unavailable" } }, { status: 503 })) as typeof fetch;
  await expect(uploadFiles("env", [file(1, "a.txt"), file(1, "b.txt")])).rejects.toMatchObject({
    data: { completedFiles: [], failedFile: "a.txt", remainingFiles: ["b.txt"] },
  });
  expect(TransferXhr.requests).toHaveLength(0);
});
