import { afterEach, beforeEach, expect, test } from "bun:test";
import { uploadFiles } from "../api/fs";

const originalFetch = globalThis.fetch;
const originalXhr = globalThis.XMLHttpRequest;
const threshold = 20 * 1024 * 1024;
const uploaded = { name: "a.bin", path: "user/a.bin", size: threshold };
let failure: "network" | "server" | "conflict" | "initialize" | "put" | "small-network" | "small-server";
const stages: string[] = [];

/** 对象上传本身成功与否和 complete 控制请求分开驱动。 */
class ObjectPut {
  upload = {};
  status = 200;
  method = "";
  onload?: () => void;
  onerror?: () => void;
  open(method: string) {
    this.method = method;
  }
  setRequestHeader() {}
  abort() {}
  send() {
    if (this.method === "POST" && failure === "small-network") {
      stages.push("small");
      this.onerror?.();
      return;
    }
    stages.push("put");
    this.status = failure === "put" ? 503 : 200;
    this.onload?.();
  }
}

/** 只使用文件元数据，不分配测试文件声明的容量。 */
function file(size: number, name: string) {
  return Object.defineProperty(new File(["x"], name), "size", { value: size });
}

beforeEach(() => {
  stages.length = 0;
  globalThis.XMLHttpRequest = ObjectPut as unknown as typeof XMLHttpRequest;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/file-transfer-policy"))
      return Response.json({ success: true, data: { maxFileBytes: 1024 ** 3, uploadTimeoutMs: 600_000 } });
    const url = String(input);
    if (url.endsWith("/fs/user")) {
      stages.push("small");
      if (failure === "small-network") throw new TypeError("connection lost");
      if (failure === "small-server")
        return Response.json({ success: false, error: { code: "SERVER_ERROR", message: "rejected" } }, { status: 500 });
      return Response.json({ success: true, data: { files: [uploaded] } });
    }
    if (url.endsWith("/file-uploads")) {
      stages.push("initialize");
      return failure === "initialize"
        ? Response.json(
            { success: false, error: { code: "SERVER_ERROR", message: "storage unavailable" } },
            { status: 503 },
          )
        : Response.json({
            success: true,
            data: { uploadId: "upload", uploadUrl: "https://storage.test/put", expiresAt: "later" },
          });
    }
    stages.push("complete");
    if (failure === "network") throw new TypeError("connection lost");
    return Response.json(
      {
        success: false,
        error: { code: failure === "conflict" ? "path_conflict" : "SERVER_ERROR", message: "rejected" },
      },
      { status: failure === "conflict" ? 409 : 500 },
    );
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.XMLHttpRequest = originalXhr;
});

// complete 可能已经提交后才丢失回执，不能把当前文件加入失败或成功列表。
test.each(["network", "server"] as const)("complete %s 错误保留当前未知结果与前后批明细", async (reason) => {
  failure = reason;
  let received: unknown;
  try {
    await uploadFiles("env", [file(threshold, "a.bin"), file(threshold + 1, "b.bin"), file(1, "c.bin")], {
      targetDir: "user",
    });
  } catch (error) {
    received = error;
  }
  expect(received).toMatchObject({
    data: { completedFiles: [uploaded], uncertainFile: "user/b.bin", remainingFiles: ["user/c.bin"] },
  });
  expect(received instanceof Error && "data" in received ? received.data : undefined).not.toHaveProperty("failedFile");
  expect(stages).toEqual(["small", "initialize", "put", "complete"]);
});

// 初始化/PUT 从未调用落盘，明确的冲突拒绝也不应被泛化为未知结果。
test.each(["initialize", "put", "conflict"] as const)("%s 的确定拒绝保留失败文件", async (reason) => {
  failure = reason;
  let received: unknown;
  try {
    await uploadFiles("env", [file(threshold, "a.bin"), file(threshold + 1, "b.bin"), file(1, "c.bin")], {
      targetDir: "user",
    });
  } catch (error) {
    received = error;
  }
  expect(received).toMatchObject({
    data: { completedFiles: [uploaded], failedFile: "user/b.bin", remainingFiles: ["user/c.bin"] },
  });
  expect(received instanceof Error && "data" in received ? received.data : undefined).not.toHaveProperty(
    "uncertainFile",
  );
});

// 普通 POST 同样可能已经写入后丢失回执，不能把单文件批次误判为确定失败。
test.each(["small-network", "small-server"] as const)("普通 POST %s 保留当前结果未知与后续未执行", async (reason) => {
  failure = reason;
  let received: unknown;
  try {
    await uploadFiles("env", [file(threshold, "a.bin"), file(1, "b.bin")], { targetDir: "user" });
  } catch (error) {
    received = error;
  }
  expect(received).toMatchObject({
    data: { completedFiles: [], uncertainFile: "user/a.bin", remainingFiles: ["user/b.bin"] },
  });
  expect(received instanceof Error && "data" in received ? received.data : undefined).not.toHaveProperty("failedFile");
  expect(stages).toEqual(["small"]);
});

// 带进度的普通 XHR 上传也必须使用同一结果未知规则。
test("普通 XHR POST 丢失回执时保留未知结果", async () => {
  failure = "small-network";
  await expect(
    uploadFiles("env", [file(threshold, "a.bin"), file(1, "b.bin")], { targetDir: "user", onProgress: () => {} }),
  ).rejects.toMatchObject({
    data: { completedFiles: [], uncertainFile: "user/a.bin", remainingFiles: ["user/b.bin"] },
  });
  expect(stages).toEqual(["small"]);
});
