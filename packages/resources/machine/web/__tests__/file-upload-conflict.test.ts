import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { ApiError } from "@fenix/web-runtime/api/request";
import { createInstance } from "i18next";
import { uploadFiles } from "../api/fs";
import { MACHINE_NS, machineResources } from "../i18n";
import { getFileOperationErrorMessage } from "../lib/file-operation-errors";

const originalFetch = globalThis.fetch;
const originalXhr = globalThis.XMLHttpRequest;
const i18n = createInstance();
await i18n.init({ lng: "zh", ns: [MACHINE_NS], resources: { zh: { [MACHINE_NS]: machineResources.zh } } });
const translate = i18n.getFixedT("zh", MACHINE_NS);

beforeEach(() => {
  globalThis.fetch = (async () =>
    Response.json({ success: true, data: { maxFileBytes: 1024 ** 3, uploadTimeoutMs: 600_000 } })) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.XMLHttpRequest = originalXhr;
});

describe("文件冲突反馈", () => {
  // 浏览器异步 load 回调收到合法 JSON null 时也必须结束请求，不能抛异常后留下上传锁。
  test.each([200, 503])("XHR %i 空对象响应拒绝请求而不悬挂", async (status) => {
    let xhr: NullXhr | undefined;
    class NullXhr {
      upload = {};
      responseText = "null";
      status = status;
      onload?: () => void;
      open() {}
      setRequestHeader() {}
      abort() {}
      send() {
        xhr = this;
      }
    }
    globalThis.XMLHttpRequest = NullXhr as unknown as typeof XMLHttpRequest;
    const pending = uploadFiles("environment", [new File(["x"], "a.txt")], { onProgress: () => {} });
    void pending.catch(() => {});
    for (let i = 0; i < 36; i++) await Promise.resolve();
    expect(xhr).toBeDefined();
    expect(() => xhr?.onload?.()).not.toThrow();
    await expect(pending).rejects.toBeInstanceOf(ApiError);
  });
  // XHR 与普通 request 必须同样把覆盖批次的部分成功交给调用方处理。
  test("覆盖上传错误保留已完成与未执行文件", async () => {
    const details = {
      completedFiles: [{ name: "a.txt", path: "user/a.txt", size: 1 }],
      failedFile: "user/b.txt",
      remainingFiles: ["user/c.txt"],
    };
    class PartialXhr {
      upload = {};
      status = 409;
      responseText = JSON.stringify({ error: { code: "version_conflict", message: "changed" }, data: details });
      onload: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      abort() {}
      send() {
        this.onload?.();
      }
    }
    globalThis.XMLHttpRequest = PartialXhr as unknown as typeof XMLHttpRequest;
    await expect(
      uploadFiles("environment", [new File(["save"], "b.txt")], { overwrite: true, onProgress: () => {} }),
    ).rejects.toMatchObject({ code: "version_conflict", data: details });
  });
  // 带进度的XHR上传必须同样保留冲突code，不能因不同传输方式显示泛化失败。
  test("进度上传 ApiError 保留冲突 code", async () => {
    class ConflictXhr {
      upload = {};
      status = 409;
      responseText = JSON.stringify({ error: { code: "path_conflict", message: "private internal path" } });
      onload: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      abort() {}
      send() {
        this.onload?.();
      }
    }
    globalThis.XMLHttpRequest = ConflictXhr as unknown as typeof XMLHttpRequest;
    await expect(
      uploadFiles("environment", [new File(["replacement"], "same.txt")], { onProgress: () => {} }),
    ).rejects.toMatchObject({ code: "path_conflict" });
  });

  // 实际请求解包应保留409信封中的稳定code，让上传、重命名和移动显示冲突文案。
  test("上传 ApiError 保留冲突 code 并映射双语反馈", async () => {
    globalThis.fetch = mock(async (input: RequestInfo | URL) =>
      String(input).endsWith("/file-transfer-policy")
        ? Response.json({ success: true, data: { maxFileBytes: 1024 ** 3, uploadTimeoutMs: 600_000 } })
        : new Response(
            JSON.stringify({
              error: { type: "path_conflict", code: "path_conflict", message: "private internal path" },
            }),
            { status: 409, headers: { "Content-Type": "application/json" } },
          ),
    );
    let uploadError: unknown;
    try {
      await uploadFiles("environment", [new File(["replacement"], "same.txt")]);
    } catch (error) {
      uploadError = error;
    }
    expect(uploadError).toBeInstanceOf(ApiError);
    expect(uploadError).toMatchObject({ code: "path_conflict" });
    expect(getFileOperationErrorMessage(uploadError, translate, "上传失败")).toBe(
      machineResources.zh.fileTree.pathConflict,
    );
    expect(getFileOperationErrorMessage(uploadError, translate, "重命名失败")).toBe(
      machineResources.zh.fileTree.pathConflict,
    );
    expect(getFileOperationErrorMessage(uploadError, translate, "移动失败")).toBe(
      machineResources.zh.fileTree.pathConflict,
    );
    expect(machineResources.zh.fileTree.pathConflict).toContain("原内容未覆盖");
    expect(machineResources.en.fileTree.pathConflict).toContain("not overwritten");
  });

  // 非冲突错误把服务端 message 原样上屏，用户与测试才能定位后端故障；只有 message 为空才退回兜底文案。
  test("非冲突错误回显服务端 message", () => {
    expect(getFileOperationErrorMessage(new ApiError("internal failure", "SERVER_ERROR"), translate, "上传失败")).toBe(
      "internal failure",
    );
    expect(getFileOperationErrorMessage(new Error("disk full"), translate, "移动失败")).toBe("disk full");
    expect(getFileOperationErrorMessage(new ApiError("", "SERVER_ERROR"), translate, "上传失败")).toBe("上传失败");
    expect(getFileOperationErrorMessage(undefined, translate, "上传失败")).toBe("上传失败");
  });
});
