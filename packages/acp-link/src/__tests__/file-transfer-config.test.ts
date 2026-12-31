import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fileOperations from "../client/file-operations";
import { registerWorkspace, unregisterWorkspace } from "../client/workspace-registry";
import { type AcpServerHandle, createAcpClient } from "../server";

const MAX_SIZE_KEY = "ACP_FILE_TRANSFER_MAX_SIZE_MB";
const TIMEOUT_KEY = "ACP_FILE_TRANSFER_TIMEOUT_SECONDS";
const originalEnv = { [MAX_SIZE_KEY]: process.env[MAX_SIZE_KEY], [TIMEOUT_KEY]: process.env[TIMEOUT_KEY] };
let workspace: string;
let server: ReturnType<typeof Bun.serve<{ channel: string }>>;
let handles: AcpServerHandle[];
let fileSocket: Bun.ServerWebSocket<{ channel: string }> | undefined;
let results: Map<string, Record<string, unknown>>;
let changes: Array<{ socket: NonNullable<typeof fileSocket>; message: Record<string, unknown> }>;
let uploadedBytes: number;
let httpRequests: number;
let websocketRequests: number;
let releaseDownload: () => void;
let workspaceRegistered: boolean;

beforeEach(async () => {
  delete process.env[MAX_SIZE_KEY];
  delete process.env[TIMEOUT_KEY];
  workspace = await mkdtemp(join(tmpdir(), "acp-transfer-config-"));
  handles = [];
  fileSocket = undefined;
  results = new Map();
  changes = [];
  uploadedBytes = 0;
  httpRequests = 0;
  websocketRequests = 0;
  workspaceRegistered = false;
  const gate = new Promise<void>((resolve) => {
    releaseDownload = resolve;
  });
  server = Bun.serve<{ channel: string }>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, bunServer) {
      const path = new URL(request.url).pathname;
      if (path.startsWith("/acp/")) {
        websocketRequests++;
        if (bunServer.upgrade(request, { data: { channel: path } })) return;
      }
      httpRequests++;
      if (request.method === "PUT") {
        uploadedBytes += (await request.arrayBuffer()).byteLength;
        return new Response(null);
      }
      if (path === "/blocked") await gate;
      return new Response(Buffer.alloc(1_048_577));
    },
    websocket: {
      message(socket, raw) {
        const message = JSON.parse(String(raw)) as Record<string, unknown>;
        if (message.type === "register" && socket.data.channel === "/acp/ws") {
          socket.send(
            JSON.stringify({
              type: "registered",
              machine_id: "transfer-config-machine",
              protocol_version: 2,
              server_epoch: "transfer-config-epoch",
              clean_slate_required: true,
            }),
          );
        } else if (message.type === "register" && socket.data.channel === "/acp/file-ws") {
          fileSocket = socket;
        } else if (message.type === "file_changed") {
          changes.push({ socket, message });
        } else if (message.type === "file_op_result") {
          results.set(String(message.request_id), message);
        }
      },
    },
  });
});

afterEach(async () => {
  releaseDownload();
  for (const handle of handles) await handle.close();
  await server.stop(true);
  if (workspaceRegistered) await unregisterWorkspace("transfer-config-environment");
  await rm(workspace, { recursive: true, force: true });
  for (const key of [MAX_SIZE_KEY, TIMEOUT_KEY] as const) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function startClient(): void {
  handles.push(
    createAcpClient({
      port: 0,
      host: "127.0.0.1",
      command: "unused-agent",
      args: [],
      cwd: workspace,
      rcsUrl: server.url.href.replace("http:", "ws:").replace(/\/$/, ""),
      machineId: "transfer-config-machine",
    }),
  );
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for file transfer test");
    await Bun.sleep(5);
  }
}

async function connectClient(): Promise<void> {
  startClient();
  await waitUntil(() => fileSocket !== undefined);
  await registerWorkspace("transfer-config-environment", workspace);
  workspaceRegistered = true;
}

async function fileOperation(operation: string, requestId: string, params: Record<string, unknown>, opId = requestId) {
  if (!fileSocket) throw new Error("File channel is not connected");
  fileSocket.send(
    JSON.stringify({
      type: "file_op",
      request_id: requestId,
      op_id: opId,
      operation,
      params: { environmentId: "transfer-config-environment", ...params },
    }),
  );
  await waitUntil(() => results.has(requestId));
  return results.get(requestId);
}

describe("ACP file transfer startup configuration", () => {
  for (const [key, overflow] of [
    [MAX_SIZE_KEY, "8589934592"],
    [TIMEOUT_KEY, "2147484"],
  ] as const) {
    for (const value of ["", " ", "invalid-secret-value", "0", "-1", "1.5", "NaN", "Infinity", "1e309", overflow]) {
      // 配置无效时必须在开启网络资源前停止，错误只标识变量名。
      test(`rejects invalid ${key} value ${JSON.stringify(value)} before opening resources`, async () => {
        process.env[key] = value;
        expect(() => {
          try {
            startClient();
          } catch (error) {
            if (error instanceof Error && value.trim()) expect(error.message).not.toContain(value);
            throw error;
          }
        }).toThrow(key);
        await Bun.sleep(10);
        expect(websocketRequests).toBe(0);
        expect(httpRequests).toBe(0);
      });
    }
  }

  // 启动后放大环境变量不能绕过已捕获的导入硬限制。
  test("uses the startup byte limit for real imports after the environment changes", async () => {
    process.env[MAX_SIZE_KEY] = "1";
    await connectClient();
    process.env[MAX_SIZE_KEY] = "2";
    const result = await fileOperation("import_file", "snapshot-import", {
      path: "user/import.bin",
      downloadUrl: new URL("/source", server.url).href,
      expectedSize: 1_048_577,
      expectedEtag: '"source-version"',
    });
    expect(result).toMatchObject({ status: "error", error_code: "payload_too_large", status_code: 413 });
    expect(result?.error).not.toContain("1GiB");
    expect(await Bun.file(join(workspace, "user/import.bin")).exists()).toBe(false);
    expect(httpRequests).toBe(0);
  });

  // 导出必须同时受服务端预算与启动硬限制约束，不能只信任控制帧。
  test("uses the startup byte limit for real exports after the environment changes", async () => {
    process.env[MAX_SIZE_KEY] = "1";
    await connectClient();
    process.env[MAX_SIZE_KEY] = "2";
    await mkdir(join(workspace, "user"));
    await writeFile(join(workspace, "user/export.bin"), Buffer.alloc(1_048_577));
    const result = await fileOperation("export_file", "snapshot-export", {
      path: "user/export.bin",
      uploadUrl: new URL("/target", server.url).href,
      maxBytes: 2_097_152,
    });
    expect(result).toMatchObject({ status: "error", error_code: "payload_too_large", status_code: 413 });
    expect(result?.error).not.toContain("1GiB");
    expect(uploadedBytes).toBe(0);
  });

  // 修改启动后的超时变量不能延长正在使用的总预算，超时文件不得发布。
  test("uses the startup timeout for real imports after the environment changes", async () => {
    process.env[TIMEOUT_KEY] = "1";
    await connectClient();
    process.env[TIMEOUT_KEY] = "600";
    const releaseTimer = setTimeout(() => releaseDownload(), 1_250);
    try {
      const result = await fileOperation("import_file", "snapshot-timeout", {
        path: "user/timeout.bin",
        downloadUrl: new URL("/blocked", server.url).href,
        expectedSize: 1_048_577,
        expectedEtag: '"source-version"',
      });
      expect(result).toMatchObject({ status: "error", error_code: "operation_timeout", status_code: 503 });
      expect(await Bun.file(join(workspace, "user/timeout.bin")).exists()).toBe(false);
    } finally {
      clearTimeout(releaseTimer);
    }
  });

  // 未配置时仍可完成已有大小范围内的真实传输，不改变默认协议行为。
  test("imports files with the default startup configuration", async () => {
    await connectClient();
    const result = await fileOperation("import_file", "default-import", {
      path: "user/default.bin",
      downloadUrl: new URL("/source", server.url).href,
      expectedSize: 1_048_577,
      expectedEtag: '"source-version"',
    });
    expect(result).toMatchObject({ status: "ok", data: { size: 1_048_577 } });
    expect((await readFile(join(workspace, "user/default.bin"))).byteLength).toBe(1_048_577);
  });
});

// 在真实上传提交和发送事件之间换线，新连接应收到事件，旧请求的响应不能跟随事件迁移。
test("重连后发送已提交上传的通知，重试只返回回执", async () => {
  const originalHandleFileOp = fileOperations.handleFileOp;
  const lateCommit = Promise.withResolvers<() => void>();
  const releaseResponse = Promise.withResolvers<void>();
  const handler = spyOn(fileOperations, "handleFileOp").mockImplementation(async (msg, sendChange, limits) => {
    if (msg.request_id !== "upload-original") return originalHandleFileOp(msg, sendChange, limits);
    const result = await originalHandleFileOp(msg, (change) => lateCommit.resolve(() => sendChange?.(change)), limits);
    await releaseResponse.promise;
    return result;
  });
  try {
    await connectClient();
    const oldSocket = fileSocket!;
    const params = { files: [{ name: "upload.txt", content: "bGF0ZQ==" }] };
    oldSocket.send(
      JSON.stringify({
        type: "file_op",
        request_id: "upload-original",
        op_id: "upload-reconnect",
        operation: "upload",
        params: { ...params, environmentId: "transfer-config-environment" },
      }),
    );

    const deliver = await lateCommit.promise;
    expect(await readFile(join(workspace, "upload.txt"), "utf8")).toBe("late");
    oldSocket.close();
    await waitUntil(() => fileSocket !== undefined && fileSocket !== oldSocket);
    deliver();
    releaseResponse.resolve();
    await waitUntil(() => changes.length === 1);
    expect(changes[0]?.socket).toBe(fileSocket!);
    expect(changes[0]?.message).toMatchObject({ type: "file_changed", kind: "upload", path: "upload.txt" });

    const retry = await fileOperation("upload", "upload-retry", params, "upload-reconnect");
    expect(retry).toMatchObject({ status: "ok", request_id: "upload-retry" });
    expect(results.has("upload-original")).toBe(false);
    expect(changes).toHaveLength(1);
  } finally {
    releaseResponse.resolve();
    handler.mockRestore();
  }
});

// 保持协议链路可用：整批只需一个机器请求，并在 HTTP 响应丢失后可重放成功项。
test("真实 file-ws 执行批量删除并重放该批回执", async () => {
  await connectClient();
  const first = join(workspace, "first.txt");
  const second = join(workspace, "second.txt");
  await writeFile(first, "first");
  await writeFile(second, "second");

  const params = { paths: ["first.txt", "second.txt"], ifMatch: "*" };
  const result = await fileOperation("delete_batch", "batch-request", params, "batch-operation");
  expect(result).toMatchObject({ status: "ok", data: ["deleted", "deleted"] });
  expect(changes.map(({ message }) => message.path)).toEqual(params.paths);

  await writeFile(first, "rebuilt");
  const retry = await fileOperation("delete_batch", "batch-retry", params, "batch-operation");
  expect(retry).toMatchObject({ status: "ok", data: ["deleted", "deleted"] });
  expect(await readFile(first, "utf8")).toBe("rebuilt");
  expect(changes).toHaveLength(2);
});
