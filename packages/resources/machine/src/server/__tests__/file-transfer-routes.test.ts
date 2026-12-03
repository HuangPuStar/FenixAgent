import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { NotFoundError } from "@fenix/platform-sdk";
import { stubDb } from "@fenix/platform-sdk/testing";
import Elysia from "elysia";
import { createStubSessionAuthGuardPlugin, resetTestAuth, setTestAuth } from "../../__tests__/guard-stubs";
import { createWebFileTransferRoutes } from "../routes/web/file-transfer";
import { createWebFsRoutes } from "../routes/web/fs";
import {
  initializeMachineModuleConfig,
  stubFileWsTransport,
  stubMachineConfig,
  stubMachineEnvironment,
} from "../testing";
import {
  closeAllFileWsConnections,
  handleFileWsMessage,
  handleFileWsOpen,
  handleFileWsRegister,
} from "../transport/file-ws-handler";
import { sendFileOpAndWait } from "../transport/file-ws-requests";

const SIZE = 20 * 1024 * 1024 + 1;
const ID = "c1c606b0-270e-4e5b-977f-ab1efb09deca";
const VERSION = "a".repeat(64);
const objects = new Map<string, { size: number; etag: string }>();
let headCount = 0;
let remoteMode: "normal" | "conflict" | "changed" | "invalid" = "normal";
const storage = Bun.serve({
  port: 0,
  fetch(request) {
    const key = new URL(request.url).pathname;
    const object = objects.get(key);
    if (!object) return new Response(null, { status: 404 });
    if (request.method === "HEAD") {
      headCount++;
      return new Response(null, { headers: { "Content-Length": String(object.size), ETag: object.etag } });
    }
    return new Response(null, { status: request.headers.get("if-match") === object.etag ? 200 : 412 });
  },
});
const routes = new Elysia()
  .use(createWebFileTransferRoutes({ authGuardPlugin: createStubSessionAuthGuardPlugin() }))
  .use(createWebFsRoutes({ authGuardPlugin: createStubSessionAuthGuardPlugin() }));
function auth(userId = "user", organizationId = "org") {
  setTestAuth({
    user: { id: userId, email: "test@example.invalid", name: "test" },
    authContext: { organizationId, userId, role: "member" },
  });
}
function request(path: string, body: unknown, environmentId = "env", signal?: AbortSignal) {
  return routes.handle(
    new Request(`http://localhost/environments/${environmentId}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    }),
  );
}
function objectKey(id = ID, user = "user", environment = "env", organization = "org") {
  return `/fenix-transfers/workspace/${organization}/${user}/${environment}/uploads/${id}`;
}
beforeEach(() => {
  initializeMachineModuleConfig();
  objects.clear();
  headCount = 0;
  remoteMode = "normal";
  auth();
  stubMachineConfig({
    defaultMachineId: "machine",
    fileTransfer: {
      endpoint: storage.url.origin,
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
      region: "us-east-1",
      bucket: "fenix-transfers",
    },
  });
  stubMachineEnvironment({
    getEnvironmentById: async (id) => ({ id, organizationId: "org", userId: "user" }),
    getOwnedEnvironment: async (id, organization, user) => {
      if (organization === "denied" || user === "denied") throw new NotFoundError("环境不存在");
      return { id, organizationId: organization, userId: user };
    },
  });
  stubDb({ select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: "machine" }] }) }) }) });
  stubFileWsTransport({
    isFileWsConnected: () => true,
    getFileCapabilities: () => ({ uploadOverwrite: true, contentVersion: true, s3Transfer: true }),
    sendFileOpAndWait: async (_machine, operation, params) => {
      if (operation === "import_file") {
        if (remoteMode === "conflict") return { status: "error", errorCode: "EEXIST", statusCode: 409 };
        const key = new URL(String(params.downloadUrl)).pathname;
        if (remoteMode === "changed") objects.set(key, { size: SIZE, etag: '"changed"' });
        const source = await fetch(String(params.downloadUrl), {
          headers: { "If-Match": String(params.expectedEtag) },
        });
        if (source.status === 412) return { status: "error", errorCode: "TRANSFER_SOURCE_CHANGED" };
        const path = String(params.path);
        return {
          status: "ok",
          data: {
            name: path.split("/").at(-1),
            path,
            size: remoteMode === "invalid" ? 1 : params.expectedSize,
            version: VERSION,
          },
        };
      }
      if (operation === "export_file") {
        objects.set(new URL(String(params.uploadUrl)).pathname, { size: SIZE, etag: '"download"' });
        return { status: "ok", data: { name: "报告.bin", size: SIZE } };
      }
      throw new Error("Large transfers must never use a snapshot or base64 operation");
    },
  });
});
afterEach(resetTestAuth);
afterAll(() => storage.stop(true));

// 一个只读接口供上传下载使用同一启动配置，不依赖 S3 配置且逐次授权。
test("policy GET returns current limits without caching or storage credentials", async () => {
  stubMachineConfig({ fileTransferMaxBytes: 67_108_864, fileTransferTimeoutMs: 30_000, fileTransfer: undefined });
  const response = await routes.handle(new Request("http://localhost/environments/env/file-transfer-policy"));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ success: true, data: { maxFileBytes: 67_108_864, uploadTimeoutMs: 30_000 } });
  auth("denied");
  expect((await routes.handle(new Request("http://localhost/environments/env/file-transfer-policy"))).status).toBe(404);
  resetTestAuth();
  expect((await routes.handle(new Request("http://localhost/environments/env/file-transfer-policy"))).status).toBe(401);
});

// 修改额度只影响原检查点；调大后 schema 不得继续拦在固定 1GiB。
test("initialization uses configured size limits and URL lifetime", async () => {
  stubMachineConfig({ fileTransferMaxBytes: 1_048_576 });
  expect((await request("file-uploads", { size: SIZE })).status).toBe(413);
  stubMachineConfig({ fileTransferMaxBytes: 2_147_483_648, fileTransferTimeoutMs: 30_000 });
  const response = await request("file-uploads", { size: 1_073_741_825 });
  expect(response.status).toBe(200);
  const { data } = (await response.json()) as { data: { uploadId: string; uploadUrl: string } };
  expect(data.uploadId[14]).toBe("4");
  expect(new URL(data.uploadUrl).searchParams.get("X-Amz-Expires")).toBe("330");
});

// 小文件旧通道也必须执行当前单文件额度，但不改旧上传的超时规则。
test("multipart upload enforces a limit below the S3 threshold", async () => {
  stubMachineConfig({ fileTransferMaxBytes: 1_048_576 });
  const form = new FormData();
  form.append("files", new File([new Uint8Array(1_048_577)], "small.bin"));
  expect(
    (await routes.handle(new Request("http://localhost/environments/env/fs/user", { method: "POST", body: form })))
      .status,
  ).toBe(413);
});

// 完成请求沿用 UUIDv4，并为这一段机器搬运使用完整配置时限，不依赖上传 ID 的时间。
test("completion uses the configured phase timeout without changing the wire params", async () => {
  stubMachineConfig({ fileTransferTimeoutMs: 30_000 });
  objects.set(objectKey(), { size: SIZE, etag: '"source"' });
  stubFileWsTransport({
    sendFileOpAndWait: async (_machine, _operation, params, timeout) => {
      expect(timeout).toBe(30_000);
      expect(params).not.toHaveProperty("limits");
      expect(params).not.toHaveProperty("timeoutMs");
      return { status: "ok", data: { name: "a.bin", path: "user/a.bin", size: SIZE, version: VERSION } };
    },
  });
  expect((await request(`file-uploads/${ID}/complete`, { path: "user/a.bin", size: SIZE })).status).toBe(200);
});

// 完整上传链路的 DTO 必须保持现有 files 结构，且只签发当前主体的随机对象。
test("initialization and completion preserve the upload DTO and server-owned key", async () => {
  const initialized = await request("file-uploads", { size: SIZE });
  expect(initialized.status).toBe(200);
  expect(initialized.headers.get("cache-control")).toBe("no-store");
  const { data } = (await initialized.json()) as { data: { uploadId: string; uploadUrl: string; expiresAt: string } };
  expect(data.uploadId).toMatch(/^[a-f0-9-]{36}$/);
  expect(new URL(data.uploadUrl).pathname).toBe(objectKey(data.uploadId));
  expect(new URL(data.uploadUrl).searchParams.get("X-Amz-Expires")).toBe("900");
  objects.set(objectKey(data.uploadId), { size: SIZE, etag: '"source"' });
  const completed = await request(`file-uploads/${data.uploadId}/complete`, { path: "user/a.bin", size: SIZE });
  expect(completed.status).toBe(200);
  expect(await completed.json()).toEqual({
    success: true,
    data: { files: [{ name: "a.bin", path: "user/a.bin", size: SIZE, version: VERSION }] },
  });
  expect(headCount).toBe(1);
});

// 同一个 UUID 不能借用原主体的 key；完成请求必须按当前组织、用户、环境重建路径。
test.each(["organization", "user", "environment"])("completion isolates reused UUID by %s", async (dimension) => {
  objects.set(objectKey(), { size: SIZE, etag: '"source"' });
  auth(dimension === "user" ? "other" : "user", dimension === "organization" ? "other" : "org");
  const response = await request(
    `file-uploads/${ID}/complete`,
    { path: "user/a.bin", size: SIZE },
    dimension === "environment" ? "other-env" : "env",
  );
  expect(response.status).toBe(404);
});

// 权限变更必须在每一个入口重新检查，已有上传 ID 不能成为授权凭据。
test.each([
  "file-uploads",
  `file-uploads/${ID}/complete`,
  "file-downloads",
])("%s rejects a currently unauthorized actor", async (endpoint) => {
  auth("denied");
  const body =
    endpoint === "file-uploads"
      ? { size: SIZE }
      : endpoint === "file-downloads"
        ? { path: "user/a.bin" }
        : { path: "user/a.bin", size: SIZE };
  const response = await request(endpoint, body);
  expect(response.status).toBe(404);
  expect(headCount).toBe(0);
});

// 声明长度和对象真实长度不一致时不能给执行端发导入指令。
test("completion rejects an object with a different HEAD length", async () => {
  objects.set(objectKey(), { size: SIZE + 1, etag: '"source"' });
  const response = await request(`file-uploads/${ID}/complete`, { path: "user/a.bin", size: SIZE });
  expect(response.status).toBe(400);
});

// 对象在 HEAD 后被替换时必须触发条件读取冲突，禁止把新对象导入 workspace。
test("HEAD-to-GET replacement fails with a source conflict", async () => {
  objects.set(objectKey(), { size: SIZE, etag: '"source"' });
  remoteMode = "changed";
  const response = await request(`file-uploads/${ID}/complete`, { path: "user/a.bin", size: SIZE });
  expect(response.status).toBe(409);
});

// 大文件只允许原子新建，同名必须返回 409 并提示改名。
test("an existing target maps to the existing conflict contract", async () => {
  objects.set(objectKey(), { size: SIZE, etag: '"source"' });
  remoteMode = "conflict";
  const response = await request(`file-uploads/${ID}/complete`, { path: "user/a.bin", size: SIZE });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: "path_conflict" } });
});

// 执行端回执也要校验，不能把错误路径或长度作为成功上传返回。
test("invalid remote transfer receipt fails closed", async () => {
  objects.set(objectKey(), { size: SIZE, etag: '"source"' });
  remoteMode = "invalid";
  expect((await request(`file-uploads/${ID}/complete`, { path: "user/a.bin", size: SIZE })).status).toBe(503);
});

// 下载准备必须复核对象大小并签入下载名称，返回原生 GET URL。
test("download preparation returns a private signed URL with encoded attachment name", async () => {
  const response = await request("file-downloads", { path: "user/报告.bin" });
  expect(response.status).toBe(200);
  const { data } = (await response.json()) as { data: { downloadUrl: string; fileName: string; size: number } };
  expect(data.fileName).toBe("报告.bin");
  expect(data.size).toBe(SIZE);
  const url = new URL(data.downloadUrl);
  expect(url.pathname).toMatch(/^\/fenix-transfers\/workspace\/org\/user\/env\/downloads\/[a-f0-9-]{36}$/);
  expect(url.searchParams.get("response-content-disposition")).toContain("filename*=UTF-8''%E6%8A%A5%E5%91%8A.bin");
  expect(headCount).toBe(1);
});

// 未配置 S3 和旧机器必须在初始化阶段拒绝，不能让浏览器白传大文件。
test("initialization rejects missing S3 and legacy execution capability", async () => {
  stubMachineConfig({ fileTransfer: undefined });
  expect((await request("file-uploads", { size: SIZE })).status).toBe(422);
  stubMachineConfig({
    fileTransfer: {
      endpoint: storage.url.origin,
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
      region: "us-east-1",
      bucket: "fenix-transfers",
    },
  });
  stubFileWsTransport({ getFileCapabilities: () => ({ uploadOverwrite: true, contentVersion: true }) });
  expect((await request("file-uploads", { size: SIZE })).status).toBe(503);
});

// 容量和 UUID 校验必须在签名和搬运前完成，客户端不能注入任意对象名。
test.each([20 * 1024 * 1024, 1.1])("initialization rejects invalid transfer size %s", async (size) => {
  expect((await request("file-uploads", { size })).status).toBe(422);
});

// 搬运控制请求可以超过 Bun 默认空闲时限，但不改变其他路由的服务器配置。
test("a live transfer outlives the server idle timeout", async () => {
  objects.set(objectKey(), { size: SIZE, etag: '"source"' });
  stubFileWsTransport({
    sendFileOpAndWait: async (_machine, _operation, params) => {
      await Bun.sleep(4500);
      return { status: "ok", data: { name: "a.bin", path: params.path, size: SIZE, version: VERSION } };
    },
  });
  const live = createWebFileTransferRoutes({ authGuardPlugin: createStubSessionAuthGuardPlugin() }).listen({
    port: 0,
    idleTimeout: 1,
  });
  try {
    const response = await fetch(`${live.server!.url.origin}/environments/env/file-uploads/${ID}/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "user/a.bin", size: SIZE }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true });
  } finally {
    await live.stop(true);
  }
}, 10000);

// 实际对象超出上限和缺失强 ETag 时不允许生成导入 GET 指令。
test.each([
  { size: 1024 * 1024 * 1024 + 1, etag: '"source"', status: 413 },
  { size: SIZE, etag: "", status: 503 },
  { size: SIZE, etag: 'W/"source"', status: 503 },
])("HEAD invalid metadata fails closed: %j", async ({ size, etag, status }) => {
  objects.set(objectKey(), { size, etag });
  expect((await request(`file-uploads/${ID}/complete`, { path: "user/a.bin", size: SIZE })).status).toBe(status);
});

// 机器传输错误正文可能来自上游响应，不能把带签名地址泄露到用户响应。
test("transfer errors keep signed URLs and upstream messages private", async () => {
  objects.set(objectKey(), { size: SIZE, etag: '"source"' });
  stubFileWsTransport({
    sendFileOpAndWait: async () => ({
      status: "error",
      error: "GET https://storage.invalid/?X-Amz-Signature=secret failed",
      errorCode: "TRANSFER_HTTP_ERROR",
    }),
  });
  const response = await request(`file-uploads/${ID}/complete`, { path: "user/a.bin", size: SIZE });
  expect(response.status).toBe(503);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.text()).not.toContain("X-Amz-Signature");
});

// 三个控制接口都必须通过宿主会话守卫，不能仅靠 UUID 或请求 body 识别用户。
test.each([
  "file-uploads",
  `file-uploads/${ID}/complete`,
  "file-downloads",
])("%s requires authentication", async (endpoint) => {
  resetTestAuth();
  const body =
    endpoint === "file-uploads"
      ? { size: SIZE }
      : endpoint === "file-downloads"
        ? { path: "user/a.bin" }
        : { path: "user/a.bin", size: SIZE };
  expect((await request(endpoint, body)).status).toBe(401);
});

// 调用方取消必须经控制请求传到执行端，失败响应不包含底层请求地址。
test("aborted completion stops the remote transfer", async () => {
  objects.set(objectKey(), { size: SIZE, etag: '"source"' });
  const controller = new AbortController();
  stubFileWsTransport({
    sendFileOpAndWait: async (_machine, _operation, _params, _timeout, options) => {
      controller.abort();
      options?.signal?.throwIfAborted();
      throw new Error("Expected a cancellation signal");
    },
  });
  const response = await request(
    `file-uploads/${ID}/complete`,
    { path: "user/a.bin", size: SIZE },
    "env",
    controller.signal,
  );
  expect(response.status).toBe(503);
  expect(await response.text()).toContain("取消或超时");
});

// acp-link 会把本地 errno 转成稳定 wire code，真实帧经过传输解析后仍应保留 404/400 语义。
test.each([
  { operation: "import_file", error_code: "not_found", status_code: 404, error: "File not found" },
  { operation: "export_file", error_code: "not_found", status_code: 404, error: "File not found" },
  {
    operation: "import_file",
    error_code: "validation_error",
    status_code: 400,
    error: "Invalid file transfer parameters",
  },
  {
    operation: "export_file",
    error_code: "validation_error",
    status_code: 400,
    error: "Invalid file transfer parameters",
  },
])("$operation preserves wire $error_code as HTTP $status_code", async ({
  operation,
  error_code,
  status_code,
  error,
}) => {
  const wsId = "transfer-wire-errors";
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      const frame = JSON.parse(String(data)) as { type: string; request_id: string };
      if (frame.type !== "file_op") return;
      handleFileWsMessage(ws, wsId, {
        type: "file_op_result",
        request_id: frame.request_id,
        status: "error",
        error,
        error_code,
        status_code,
      });
    },
    close() {},
  };
  handleFileWsOpen(ws, wsId);
  handleFileWsRegister(wsId, { machine_id: "machine", capabilities: { s3Transfer: true } });
  stubFileWsTransport({ sendFileOpAndWait });
  objects.set(objectKey(), { size: SIZE, etag: '"source"' });
  try {
    const response =
      operation === "import_file"
        ? await request(`file-uploads/${ID}/complete`, { path: "user/a.bin", size: SIZE })
        : await request("file-downloads", { path: "user/a.bin" });
    expect(response.status).toBe(status_code);
    expect(await response.json()).toMatchObject({ error: { type: error_code } });
  } finally {
    closeAllFileWsConnections();
  }
});
