import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import {
  buildPreviewSourceUrl,
  buildUploadUrl,
  downloadWorkspacePath,
  encodeWorkspaceUrlPath,
  fsApi,
  readPreviewSource,
} from "@fenix/resource-machine/web";

const fetchMock = {
  lastUrl: "",
  method: "",
  body: null as BodyInit | null | undefined,
};

// `globalThis.fetch` 是进程级全局且 Bun 的测试文件共享同一进程：装桩后必须还原，否则其后运行的文件
// 会收到这里的桩响应，表现为「单跑通过、全量失败」。
let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  fetchMock.lastUrl = "";
  fetchMock.method = "";
  fetchMock.body = null;
  originalFetch = globalThis.fetch;
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (String(input).endsWith("/file-transfer-policy"))
      return Response.json({ success: true, data: { maxFileBytes: 1024 ** 3, uploadTimeoutMs: 600_000 } });
    fetchMock.lastUrl = String(input);
    fetchMock.method = init?.method ?? "GET";
    fetchMock.body = init?.body ?? null;
    return new Response(JSON.stringify({ success: true, data: { files: [] } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("buildUploadUrl", () => {
  // 回归：未选中目录（targetDir 为空）上传到 workspace 根，URL 必须以 /fs/ 结尾，
  // 否则 Elysia splat 路由不匹配空段，后端返回 404
  test("empty targetDir keeps trailing slash (/fs/)", () => {
    expect(buildUploadUrl("env_1")).toBe("/web/environments/env_1/fs/");
    expect(buildUploadUrl("env_1", "")).toBe("/web/environments/env_1/fs/");
  });

  // 指定子目录时拼接目录路径，保持上传到非根目录的既有行为
  test("non-empty targetDir is appended after /fs/", () => {
    expect(buildUploadUrl("env_1", "docs")).toBe("/web/environments/env_1/fs/docs");
  });

  // 带前导斜杠的 targetDir（如 "/docs"）需去除前导斜杠，避免拼出双斜杠
  test("leading slashes of targetDir are stripped", () => {
    expect(buildUploadUrl("env_1", "/docs/notes")).toBe("/web/environments/env_1/fs/docs/notes");
  });

  // 环境 ID 需 URL 编码，与 request() 路径参数替换行为保持一致
  test("environment id is URL-encoded", () => {
    expect(buildUploadUrl("a b")).toBe("/web/environments/a%20b/fs/");
  });
  test("workspace path segments are URL-encoded", () => {
    expect(buildUploadUrl("env_1", "docs/a#b c")).toBe("/web/environments/env_1/fs/docs/a%23b%20c");
  });
});

describe("workspace path URL encoding", () => {
  test("preserves separators and encodes URL fragment characters", () => {
    expect(encodeWorkspaceUrlPath("user/abcd#1234.txt")).toBe("user/abcd%231234.txt");
  });

  test("read and write requests send the complete encoded file name", async () => {
    await fsApi.readFile("env_1", "user/abcd#1234.txt");
    expect(fetchMock.lastUrl).toBe("/web/environments/env_1/fs/user/abcd%231234.txt");

    await fsApi.writeFile("env_1", "user/abcd#1234.txt", "content");
    expect(fetchMock.lastUrl).toBe("/web/environments/env_1/fs/user/abcd%231234.txt");
    expect(fetchMock.method).toBe("PUT");
  });
});

describe("preview source read", () => {
  // 预览 URL 是域模块的产物（§5.8：组件不拼后端 URL）：包内的预览器只接收这里拼好的字符串。
  test("builds the host file-proxy preview URL with encoded segments", () => {
    expect(buildPreviewSourceUrl("env_1", "user/abcd#1234.txt")).toBe(
      "/web/environments/env_1/fs/user/abcd%231234.txt?preview=true",
    );
    expect(buildPreviewSourceUrl("env 1", "user/a b.md")).toBe(
      "/web/environments/env%201/fs/user/a%20b.md?preview=true",
    );
  });

  // 取数原语注入给包内预览器：同源请求必须带 cookie（预览路由受会话鉴权），并透传调用方的 signal。
  test("reads the preview bytes with credentials and the caller signal", async () => {
    const controller = new AbortController();
    let seenInit: RequestInit | undefined;
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      fetchMock.lastUrl = String(input);
      seenInit = init;
      return new Response("hello", { status: 200, headers: { "Content-Type": "text/plain" } });
    }) as unknown as typeof fetch;

    const response = await readPreviewSource("/web/environments/env_1/fs/user/a.md?preview=true", {
      signal: controller.signal,
    });

    expect(fetchMock.lastUrl).toBe("/web/environments/env_1/fs/user/a.md?preview=true");
    expect(seenInit?.credentials).toBe("include");
    expect(seenInit?.signal).toBe(controller.signal);
    expect(await response.text()).toBe("hello");
  });
});

describe("workspace download", () => {
  // 下载文本文件也必须显式请求 binary 模式，避免把统一 JSON 响应作为字符串文件落盘。
  test("requests original file bytes with explicit binary mode", async () => {
    const bytes = new Uint8Array([0, 1, 2, 255]);
    globalThis.fetch = mock(async (input: RequestInfo | URL): Promise<Response> => {
      fetchMock.lastUrl = String(input);
      return new Response(bytes, { status: 200, headers: { "X-File-Type": "binary" } });
    }) as unknown as typeof fetch;

    const blob = await downloadWorkspacePath("env 1", "user/a#b.txt", false);

    expect(fetchMock.lastUrl).toBe("/web/environments/env%201/fs/user/a%23b.txt?mode=binary");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
  });

  // 防御性校验响应协议，避免服务端契约回退时静默下载 JSON 错误内容。
  test("rejects a successful non-binary file response", async () => {
    globalThis.fetch = mock(
      async (): Promise<Response> =>
        new Response(JSON.stringify({ success: true, data: { content: "hello" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    ) as unknown as typeof fetch;

    await expect(downloadWorkspacePath("env_1", "user/a.txt", false)).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
  });

  // 目录下载使用独立 ZIP 端点，不要求文件流的 X-File-Type 标记。
  test("keeps directory downloads on the ZIP endpoint", async () => {
    globalThis.fetch = mock(async (input: RequestInfo | URL): Promise<Response> => {
      fetchMock.lastUrl = String(input);
      return new Response(new Uint8Array([80, 75]), { status: 200, headers: { "Content-Type": "application/zip" } });
    }) as unknown as typeof fetch;

    await downloadWorkspacePath("env_1", "user/my folder", true);

    expect(fetchMock.lastUrl).toBe("/web/environments/env_1/fs/download-zip?path=user%2Fmy+folder");
  });
});

describe("uploadChatFiles", () => {
  // Chat 的拖拽、Paperclip 和文件面板共用此入口，目标必须固定为 user/，不得受浏览目录影响。
  test("always uploads to the user file area", async () => {
    const { uploadChatFiles } = await import("@fenix/resource-machine/web");
    await uploadChatFiles("env_1", [new File(["content"], "a.txt")]);
    expect(fetchMock.lastUrl).toBe("/web/environments/env_1/fs/user");
    expect(fetchMock.method).toBe("POST");
  });
});

describe("uploadFiles", () => {
  // 回归：无 targetDir 时实际发出的请求 URL 以 /fs/ 结尾（修复根上传 404 的端到端断言）
  test("upload without targetDir sends POST to /fs/", async () => {
    const { uploadFiles } = await import("@fenix/resource-machine/web");
    await uploadFiles("env_1", [new File(["content"], "a.txt")]);
    expect(fetchMock.lastUrl).toBe("/web/environments/env_1/fs/");
    expect(fetchMock.method).toBe("POST");
    expect(fetchMock.body).toBeInstanceOf(FormData);
  });

  // 指定目录时上传请求指向对应子目录，URL 行为与根上传一致收敛于 buildUploadUrl
  test("upload with targetDir sends POST to /fs/<dir>", async () => {
    const { uploadFiles } = await import("@fenix/resource-machine/web");
    await uploadFiles("env_1", [new File(["content"], "a.txt")], { targetDir: "docs" });
    expect(fetchMock.lastUrl).toBe("/web/environments/env_1/fs/docs");
    expect(fetchMock.method).toBe("POST");
  });
});
