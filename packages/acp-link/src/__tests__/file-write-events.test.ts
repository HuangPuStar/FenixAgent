import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleFileOp } from "../client/file-operations";
import type { FileTransferChange } from "../client/file-transfer-operations";
import { initRegistry, registerWorkspace } from "../client/workspace-registry";

let workspace: string;
let environmentId: string;
let events: FileTransferChange[];

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), "acp-link-write-events-"));
  environmentId = crypto.randomUUID();
  events = [];
  await initRegistry(workspace);
  await registerWorkspace(environmentId, workspace);
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function execute(operation: string, opId: string, params: Record<string, unknown>) {
  return handleFileOp(
    {
      type: "file_op",
      request_id: crypto.randomUUID(),
      operation,
      op_id: opId,
      source: "api",
      params: { ...params, environmentId },
    },
    (change) => events.push(change),
  );
}

// 写入回执重放和失败的 create-only 写入均不能再次通知订阅者。
test("远程写入仅在实际提交时通知规范路径", async () => {
  const input = { path: "./note.txt", content: "published", createOnly: true };
  expect(await execute("write", "write-new", input)).toMatchObject({ status: "ok" });
  expect(await execute("write", "write-new", { ...input, path: "note.txt" })).toMatchObject({ status: "ok" });
  expect(await execute("write", "write-conflict", input)).toMatchObject({ status: "error" });
  expect(events).toMatchObject([{ kind: "write", path: "note.txt", source: "api" }]);
});

// 双路径失效同时覆盖经别名与实际目录打开的编辑器，重放不重复发布事件。
test("经工作区内部目录别名写入时发布请求路径和实际路径", async () => {
  await mkdir(join(workspace, "real"));
  await symlink(join(workspace, "real"), join(workspace, "alias"));
  const input = { path: "./alias/note.txt", content: "published", createOnly: true };
  expect(await execute("write", "write-alias", input)).toMatchObject({ status: "ok" });
  expect(await execute("write", "write-alias", { ...input, path: "real/note.txt" })).toMatchObject({ status: "ok" });
  expect(await Bun.file(join(workspace, "real/note.txt")).text()).toBe("published");
  expect(events).toMatchObject([
    { kind: "write", path: "alias/note.txt" },
    { kind: "write", path: "real/note.txt" },
  ]);
});

// 递归创建只发布请求目录；目录已存在或目标无效时不产生新变更。
test("远程创建目录只在目录实际创建后广播", async () => {
  const input = { path: "./parent/child" };
  expect(await execute("mkdir", "mkdir-new", input)).toMatchObject({ status: "ok", data: input });
  expect(await execute("mkdir", "mkdir-new", { path: "parent/child" })).toMatchObject({ status: "ok" });
  expect(await execute("mkdir", "mkdir-invalid", { path: "../escape" })).toMatchObject({ status: "error" });
  expect(events).toMatchObject([{ kind: "mkdir", path: "parent/child", source: "api" }]);
});
