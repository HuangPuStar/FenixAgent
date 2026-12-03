import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cancelFileOp, handleFileOp } from "../client/file-operations";
import { initRegistry, registerWorkspace, unregisterWorkspace } from "../client/workspace-registry";

let workspace: string;
let server: ReturnType<typeof Bun.serve>;
let release: () => void;
let downloading: Promise<void>;
let uploaded: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "acp-s3-transfer-"));
  release = () => {};
  await initRegistry(workspace);
  await registerWorkspace("file-s3-environment", workspace);
  uploaded = "";
  let entered = () => {};
  downloading = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method === "PUT") {
        uploaded = await request.text();
        return new Response(null);
      }
      if (new URL(request.url).pathname === "/blocked") {
        entered();
        await gate;
      }
      return new Response("runtime bytes");
    },
  });
});

afterEach(async () => {
  release();
  await server.stop(true);
  await unregisterWorkspace("file-s3-environment");
  await rm(workspace, { recursive: true, force: true });
});

function frame(operation: string, requestId: string, extra: Record<string, unknown> = {}) {
  return {
    type: "file_op" as const,
    request_id: requestId,
    operation,
    op_id: requestId,
    actor_id: "file-s3-user",
    source: "user",
    params: { environmentId: "file-s3-environment", ...extra },
  };
}

// 注册只维护工作区映射，不能触发独立的大文件暂存回收。
test("registering a workspace leaves abandoned transfer files untouched", async () => {
  const nested = join(workspace, "registration-only");
  const staging = join(workspace, ".fenix-transfer-staging");
  await mkdir(nested);
  await mkdir(staging, { mode: 0o700 });
  const stale = join(staging, `${crypto.randomUUID()}.part`);
  await writeFile(stale, "abandoned transfer");
  const expired = new Date(Date.now() - 25 * 60 * 60_000);
  await utimes(stale, expired, expired);
  try {
    await registerWorkspace("registration-only", nested);
    expect(await Bun.file(stale).exists()).toBe(true);
    expect(await readFile(stale, "utf8")).toBe("abandoned transfer");
  } finally {
    await unregisterWorkspace("registration-only");
  }
});

// 新搬运指令必须使用 SDK 流式落盘，并只为首次提交发出变更事件。
test("imports an object over file-op and emits a single committed change", async () => {
  const message = frame("import_file", "import-event", {
    path: "user/large.bin",
    downloadUrl: new URL("/source", server.url).href,
    expectedSize: 13,
    expectedEtag: '"source-version"',
  });
  const changes: unknown[] = [];
  const result = await handleFileOp(message, (change) => changes.push(change));
  expect(result).toMatchObject({ status: "ok", data: { name: "large.bin", path: "user/large.bin", size: 13 } });
  expect(await readFile(join(workspace, "user/large.bin"), "utf8")).toBe("runtime bytes");
  expect(changes).toEqual([
    {
      type: "file_changed",
      environment_id: "file-s3-environment",
      path: "user/large.bin",
      kind: "upload",
      source: "user",
      actor_id: "file-s3-user",
    },
  ]);
  expect((await handleFileOp(message, (change) => changes.push(change))).status).toBe("ok");
  expect(changes).toHaveLength(1);
});

// 工作区单文件导出必须把字节直接传给对象存储，响应只携带小型元数据。
test("exports workspace bytes over file-op without a base64 response", async () => {
  await mkdir(join(workspace, "user"));
  await writeFile(join(workspace, "user/source.bin"), "runtime bytes");
  const result = await handleFileOp(
    frame("export_file", "export-bytes", {
      path: "user/source.bin",
      uploadUrl: new URL("/target", server.url).href,
      maxBytes: 1_073_741_824,
    }),
  );
  expect(result).toEqual({
    type: "file_op_result",
    request_id: "export-bytes",
    status: "ok",
    data: { name: "source.bin", size: 13 },
  });
  expect(uploaded).toBe("runtime bytes");
});

// 文件通道取消必须中断正在下载的导入，不能在错误响应后迟到落盘。
test("cancels an in-flight S3 import before publication", async () => {
  const pending = handleFileOp(
    frame("import_file", "import-cancel", {
      path: "user/cancel.bin",
      downloadUrl: new URL("/blocked", server.url).href,
      expectedSize: 13,
      expectedEtag: '"source-version"',
    }),
  );
  await downloading;
  cancelFileOp("import-cancel");
  release();
  expect(await pending).toMatchObject({ status: "error", error_code: "operation_timeout", status_code: 503 });
  expect((await readdir(workspace, { recursive: true })).filter((path) => path.endsWith("cancel.bin"))).toEqual([]);
});
