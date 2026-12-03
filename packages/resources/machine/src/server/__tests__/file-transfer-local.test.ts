import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubSessionAuthGuardPlugin, resetTestAuth, setTestAuth } from "../../__tests__/guard-stubs";
import { createWebFileTransferRoutes } from "../routes/web/file-transfer";
import { type FileEventFrame, subscribe } from "../services/file-event-queue";
import {
  initializeMachineModuleConfig,
  lockMachineWorkspaceRoot,
  stubMachineEnvironmentRecord,
  unlockMachineWorkspaceRoot,
} from "../testing";

const bytes = new Uint8Array(20 * 1024 * 1024 + 1).fill(71);
const objects = new Map<string, Uint8Array<ArrayBuffer>>();
const storage = Bun.serve({
  port: 0,
  async fetch(request) {
    const key = new URL(request.url).pathname;
    if (request.method === "PUT") {
      objects.set(key, new Uint8Array(await request.arrayBuffer()));
      return new Response(null);
    }
    const body = objects.get(key);
    if (!body) return new Response(null, { status: 404 });
    if (request.method === "HEAD")
      return new Response(null, { headers: { "Content-Length": String(body.byteLength), ETag: '"local-source"' } });
    if (request.headers.has("if-match") && request.headers.get("if-match") !== '"local-source"')
      return new Response(null, { status: 412 });
    return new Response(body, { headers: { "Content-Length": String(body.byteLength), ETag: '"local-source"' } });
  },
});
const routes = createWebFileTransferRoutes({ authGuardPlugin: createStubSessionAuthGuardPlugin() });
let workspaceRoot = "";
beforeEach(async () => {
  initializeMachineModuleConfig({
    fileTransfer: {
      endpoint: storage.url.origin,
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
      region: "us-east-1",
      bucket: "fenix-transfers",
    },
  });
  stubMachineEnvironmentRecord({ id: "local-env", organizationId: "org", userId: "user" });
  setTestAuth({
    user: { id: "user", email: "test@example.invalid", name: "test" },
    authContext: { organizationId: "org", userId: "user", role: "member" },
  });
  workspaceRoot = await mkdtemp(join(tmpdir(), "machine-large-local-"));
  await lockMachineWorkspaceRoot(workspaceRoot);
  objects.clear();
});
afterEach(async () => {
  resetTestAuth();
  unlockMachineWorkspaceRoot();
  await rm(workspaceRoot, { force: true, recursive: true });
});
afterAll(() => storage.stop(true));
function post(endpoint: string, body: unknown, opId?: string) {
  return routes.handle(
    new Request(`http://localhost/environments/local-env/${endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(opId ? { "x-file-op-id": opId } : {}) },
      body: JSON.stringify(body),
    }),
  );
}

// 本地与远程使用同一个 SDK 安全流，重复 complete 只回放结果且只发布一次事件。
test("local large upload and download retain bytes and replay without duplicate events", async () => {
  const initialized = await post("file-uploads", { size: bytes.byteLength });
  expect(initialized.status).toBe(200);
  const { data: initializedData } = (await initialized.json()) as { data: { uploadId: string; uploadUrl: string } };
  expect((await fetch(initializedData.uploadUrl, { method: "PUT", body: bytes })).ok).toBe(true);
  const frames: FileEventFrame[] = [];
  const unsubscribe = subscribe("local-env", (frame) => frames.push(frame));
  try {
    const complete = () =>
      post(`file-uploads/${initializedData.uploadId}/complete`, {
        path: "user/nested/large.bin",
        size: bytes.byteLength,
      });
    const first = await complete();
    expect(first.status).toBe(200);
    const firstResult = await first.json();
    const replay = await complete();
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(firstResult);
    await Bun.sleep(5);
    expect(frames.filter((frame) => frame.type === "file_changed" && frame.kind === "upload")).toHaveLength(1);
    const actual = await readFile(join(workspaceRoot, "org/user/local-env/user/nested/large.bin"));
    expect(createHash("sha256").update(actual).digest("hex")).toBe(createHash("sha256").update(bytes).digest("hex"));
    const prepared = await post("file-downloads", { path: "user/nested/large.bin" });
    expect(prepared.status).toBe(200);
    const { data } = (await prepared.json()) as { data: { downloadUrl: string; size: number } };
    const downloaded = new Uint8Array(await (await fetch(data.downloadUrl)).arrayBuffer());
    expect(data.size).toBe(bytes.byteLength);
    expect(createHash("sha256").update(downloaded).digest("hex")).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
    const conflictId = "d6a9da75-ecee-4bc1-b1ba-f229d7fc8471";
    objects.set(`/fenix-transfers/workspace/org/user/local-env/uploads/${conflictId}`, bytes);
    expect(
      (await post(`file-uploads/${conflictId}/complete`, { path: "user/nested/large.bin", size: bytes.byteLength }))
        .status,
    ).toBe(409);
    expect((await readFile(join(workspaceRoot, "org/user/local-env/user/nested/large.bin"))).byteLength).toBe(
      bytes.byteLength,
    );
  } finally {
    unsubscribe();
  }
});

// 整文件重传生成新临时对象时，相同操作与内容仍须复用回执，只提交并发布一次。
test("新对象复用调用方 opId 不重复落盘且拒绝不同内容", async () => {
  const frames: FileEventFrame[] = [];
  const unsubscribe = subscribe("local-env", (frame) => frames.push(frame));
  const upload = async (content: Uint8Array<ArrayBuffer>) => {
    const initialized = await post("file-uploads", { size: content.byteLength });
    const { data } = (await initialized.json()) as { data: { uploadId: string; uploadUrl: string } };
    expect((await fetch(data.uploadUrl, { method: "PUT", body: content })).ok).toBe(true);
    return post(
      `file-uploads/${data.uploadId}/complete`,
      {
        path: "user/retry.bin",
        size: content.byteLength,
      },
      "same-upload-operation",
    );
  };
  try {
    const first = await upload(bytes);
    expect(first.status).toBe(200);
    const replay = await upload(bytes);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(await first.json());
    const changed = new Uint8Array(bytes);
    changed[0] = 72;
    const conflict = await upload(changed);
    expect(conflict.status).toBe(400);
    expect(await conflict.json()).toMatchObject({ error: { type: "validation_error" } });
    await Bun.sleep(5);
    expect(frames.filter((frame) => frame.type === "file_changed" && frame.kind === "upload")).toHaveLength(1);
    expect(new Uint8Array(await readFile(join(workspaceRoot, "org/user/local-env/user/retry.bin")))).toEqual(bytes);
  } finally {
    unsubscribe();
  }
});
