import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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

// 删除和重命名的请求路径与实际路径都可能对应其它页面打开的编辑器。
test("目录别名的重命名保留两组路径，删除通知两种路径", async () => {
  const actual = join(workspace, "real");
  await mkdir(actual);
  await symlink(actual, join(workspace, "alias"));
  await writeFile(join(actual, "before.txt"), "note");

  expect(
    await execute("rename", "rename-alias", { oldPath: "./alias/before.txt", newPath: "./alias/after.txt" }),
  ).toMatchObject({ status: "ok", data: { oldPath: "./alias/before.txt", newPath: "./alias/after.txt" } });
  expect(await Bun.file(join(actual, "after.txt")).text()).toBe("note");
  expect(await execute("delete", "delete-alias", { path: "./alias/after.txt" })).toMatchObject({ status: "ok" });
  expect(await Bun.file(join(actual, "after.txt")).exists()).toBe(false);
  expect(events).toMatchObject([
    { kind: "rename", path: "alias/before.txt", to: "alias/after.txt" },
    { kind: "rename", path: "real/before.txt", to: "real/after.txt" },
    { kind: "delete", path: "alias/after.txt" },
    { kind: "delete", path: "real/after.txt" },
  ]);
});

// 只解析目录别名，删除末级符号链接时必须保留链接指向的正文。
test("经目录别名删除符号链接仅删除请求的目录项", async () => {
  const actual = join(workspace, "real");
  await mkdir(actual);
  await symlink(actual, join(workspace, "alias"));
  await writeFile(join(actual, "target.txt"), "keep");
  await symlink("target.txt", join(actual, "link.txt"));
  expect(await execute("delete", "delete-link", { path: "alias/link.txt" })).toMatchObject({ status: "ok" });
  expect(await Bun.file(join(actual, "target.txt")).text()).toBe("keep");
  expect(await Bun.file(join(actual, "link.txt")).exists()).toBe(false);
  expect(events.map(({ path }) => path)).toEqual(["alias/link.txt", "real/link.txt"]);
});
