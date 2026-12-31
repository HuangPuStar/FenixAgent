import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeReadFingerprint, MAX_BATCH_DELETE_PATHS } from "@fenix/plugin-sdk/file-delete-contract";
import { setDeleteBatchBeforeTargetHookForTest } from "../client/file-delete-operation";
import { cancelFileOp, handleFileOp } from "../client/file-operations";
import { initRegistry, registerWorkspace } from "../client/workspace-registry";

let root: string;
let environmentId: string;
let events: string[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "acp-link-delete-"));
  environmentId = crypto.randomUUID();
  events = [];
  await initRegistry(root);
  await registerWorkspace(environmentId, root);
});

afterEach(async () => {
  setDeleteBatchBeforeTargetHookForTest();
  await rm(root, { recursive: true, force: true });
});

function remove(path: string, opId = "batch-delete", ifMatch?: string) {
  const requestId = crypto.randomUUID();
  const result = handleFileOp(
    {
      type: "file_op",
      operation: "delete",
      request_id: requestId,
      op_id: opId,
      params: { environmentId, path, ifMatch },
    },
    (event) => events.push(event.path),
  );
  return { requestId, result };
}

// 删除回执需要覆盖等价路径，避免重试重复通知或删除重建的文件。
test("重试删除只广播一次并保留重建文件", async () => {
  const target = join(root, "a.txt");
  await writeFile(target, "original");
  const first = remove("a.txt");
  expect(await first.result).toMatchObject({ request_id: first.requestId, status: "ok", data: { ok: true } });
  const retry = remove("./a.txt");
  expect(await retry.result).toMatchObject({ request_id: retry.requestId, status: "ok", data: { ok: true } });
  await writeFile(target, "replacement");
  expect(await remove("a.txt").result).toMatchObject({ status: "ok" });
  expect(await readFile(target, "utf8")).toBe("replacement");
  expect(events).toEqual(["a.txt"]);

  expect(await remove("a.txt", "new-delete").result).toMatchObject({ status: "ok" });
  expect(await Bun.file(target).exists()).toBe(false);
  expect(events).toEqual(["a.txt", "a.txt"]);
});

// 并发重试共享执行，同批次的不同目标仍分别删除。
test("并发删除按操作 ID 和目标路径去重", async () => {
  await writeFile(join(root, "a.txt"), "a");
  await writeFile(join(root, "b.txt"), "b");
  const results = await Promise.all([remove("a.txt").result, remove("./a.txt").result, remove("b.txt").result]);
  expect(results.map(({ status }) => status)).toEqual(["ok", "ok", "ok"]);
  expect(events.sort()).toEqual(["a.txt", "b.txt"]);
  expect(await Bun.file(join(root, "a.txt")).exists()).toBe(false);
  expect(await Bun.file(join(root, "b.txt")).exists()).toBe(false);
});

// 满批回执保护重建文件，复用旧 ID 增加目标时也不能挤掉已成功的回执。
test("批量回执达到上限仍可重试全部原目标", async () => {
  const paths = Array.from({ length: MAX_BATCH_DELETE_PATHS }, (_, index) => `file-${index}.txt`);
  const rebuilt = join(root, "file-0.txt");
  const extra = join(root, "extra.txt");
  await writeFile(rebuilt, "original");
  await writeFile(extra, "keep");
  for (const path of paths) expect(await remove(path).result).toMatchObject({ status: "ok" });
  await writeFile(rebuilt, "replacement");

  // 四批合计 1024 条路径，按旧路径容量淘汰会丢掉首批回执。
  for (const opId of ["batch-2", "batch-3", "batch-4"]) {
    for (const path of paths) expect(await remove(`${opId}-${path}`, opId).result).toMatchObject({ status: "ok" });
  }
  const broadcastsBeforeReplay = events.length;
  const oversized = await handleFileOp({
    type: "file_op",
    operation: "delete_batch",
    request_id: "oversized-batch",
    op_id: "batch-delete",
    params: { environmentId, paths: [...paths, "extra.txt"] },
  });
  expect(oversized).toMatchObject({ status: "error", error_code: "validation_error", status_code: 400 });
  expect(await readFile(extra, "utf8")).toBe("keep");

  // 升级前的主服务可能仍逐条发送超过上限的目标，机器不能执行半批后拒绝剩余单帧。
  expect(await remove("extra.txt").result).toMatchObject({ status: "ok" });
  expect(await Bun.file(extra).exists()).toBe(false);
  for (const path of paths) expect(await remove(path).result).toMatchObject({ status: "ok" });

  expect(events.slice(0, paths.length)).toEqual(paths);
  expect(events).toHaveLength(broadcastsBeforeReplay + 1);
  expect(events.at(-1)).toBe("extra.txt");
  expect(await readFile(rebuilt, "utf8")).toBe("replacement");
});

// 条件删除重试复用首次结果，首次提交仍须检验目标版本。
test("命中条件删除回执后不重新读取已删除或重建的文件", async () => {
  const path = "conditional.txt";
  const target = join(root, path);
  await writeFile(target, "original");
  const { size, mtimeMs } = await stat(target);
  const ifMatch = computeReadFingerprint(size, mtimeMs);
  const opId = "conditional-delete";

  expect(await remove(path, opId, '"stale"').result).toMatchObject({
    status: "error",
    error_code: "version_conflict",
    data: { etag: ifMatch, size, mtimeMs },
  });
  expect(await readFile(target, "utf8")).toBe("original");
  expect(await remove(path, opId, ifMatch).result).toMatchObject({ status: "ok" });
  expect(await remove(path, opId, ifMatch).result).toMatchObject({ status: "ok" });

  await writeFile(target, "replacement");
  expect(await remove(path, opId, ifMatch).result).toMatchObject({ status: "ok" });
  expect(await remove(path, opId, "*").result).toMatchObject({ status: "error", error_code: "validation_error" });
  expect(await remove(path, "another-delete", ifMatch).result).toMatchObject({
    status: "error",
    error_code: "version_conflict",
  });
  expect(await readFile(target, "utf8")).toBe("replacement");
  expect(events).toEqual([path]);
});

// 主服务在机器升级后才开始转发 If-Match，旧帧的成功回执仍要保护重建的文件。
test("主服务升级后携带条件重放旧删除回执", async () => {
  const path = "upgrade.txt";
  const target = join(root, path);
  await writeFile(target, "before");
  const { size, mtimeMs } = await stat(target);
  const condition = computeReadFingerprint(size, mtimeMs);
  const opId = "delete-across-server-upgrade";

  expect(await remove(path, opId).result).toMatchObject({ status: "ok" });
  expect(await remove(path, opId, condition).result).toMatchObject({ status: "ok" });
  await writeFile(target, "after upgrade");
  expect(await remove(path, opId, condition).result).toMatchObject({ status: "ok" });
  expect(await readFile(target, "utf8")).toBe("after upgrade");
  expect(events).toEqual([path]);
});

// 下一目标尚未开始时，其他操作触发的淘汰也不能挤掉同批已成功的目标。
test("批量删除跨目标持有回执，缓存受压后重试不删除重建文件", async () => {
  const first = join(root, "first.txt");
  const second = join(root, "second.txt");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await writeFile(first, "initial");
  await writeFile(second, "second");
  setDeleteBatchBeforeTargetHookForTest(async (path) => {
    if (path === "second.txt") {
      entered.resolve();
      await release.promise;
    }
  });

  const batch = (requestId: string) =>
    handleFileOp(
      {
        type: "file_op",
        operation: "delete_batch",
        op_id: "protected-batch",
        request_id: requestId,
        params: { environmentId, paths: ["first.txt", "second.txt"] },
      },
      (event) => events.push(event.path),
    );
  const original = batch("original-batch");
  try {
    await entered.promise;
    await writeFile(first, "rebuilt");
    for (let i = 0; i < 1000; i++) {
      const opId = `pressure-${i}`;
      expect(await remove(`${opId}.txt`, opId).result).toMatchObject({ status: "ok" });
    }
  } finally {
    release.resolve();
  }

  expect(await original).toMatchObject({ status: "ok", data: ["deleted", "deleted"] });
  const count = events.length;
  expect(await batch("retried-batch")).toMatchObject({ status: "ok", data: ["deleted", "deleted"] });
  expect(await readFile(first, "utf8")).toBe("rebuilt");
  expect(events).toHaveLength(count);
});

// 批次保留成功项回执，失败项在文件条件修正后可以继续执行。
test("批量条件删除部分成功后只重试失败路径", async () => {
  await writeFile(join(root, "first.txt"), "initial");
  const batch = () =>
    handleFileOp(
      {
        type: "file_op",
        operation: "delete_batch",
        request_id: crypto.randomUUID(),
        op_id: "partial-batch",
        params: { environmentId, paths: ["first.txt", "second.txt"], ifMatch: "*" },
      },
      (event) => events.push(event.path),
    );
  expect(await batch()).toMatchObject({ status: "ok", data: ["deleted", "not_found"] });
  await writeFile(join(root, "first.txt"), "rebuilt");
  await writeFile(join(root, "second.txt"), "available");
  expect(await batch()).toMatchObject({ status: "ok", data: ["deleted", "deleted"] });
  expect(await readFile(join(root, "first.txt"), "utf8")).toBe("rebuilt");
  expect(events).toEqual(["first.txt", "second.txt"]);
});

// 取消保留已成功目标的回执，尚未执行的目标须等待原 ID 的重试。
test("取消后不再开始其他删除，原批重试不会删除重建文件", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const paths = ["first.txt", "second.txt", "third.txt"];
  for (const path of paths) await writeFile(join(root, path), "original");
  setDeleteBatchBeforeTargetHookForTest(async (path) => {
    if (path === "second.txt") {
      started.resolve();
      await release.promise;
    }
  });
  const run = (requestId: string) =>
    handleFileOp(
      {
        type: "file_op",
        request_id: requestId,
        operation: "delete_batch",
        op_id: "cancelled-batch",
        params: { environmentId, paths },
      },
      (event) => events.push(event.path),
    );
  const pending = run("cancel-first-request");
  try {
    await started.promise;
    cancelFileOp("cancel-first-request");
  } finally {
    release.resolve();
  }
  expect(await pending).toMatchObject({ status: "error", error_code: "operation_timeout" });
  expect(events).toEqual(["first.txt"]);
  expect(await readFile(join(root, "second.txt"), "utf8")).toBe("original");
  expect(await readFile(join(root, "third.txt"), "utf8")).toBe("original");

  await writeFile(join(root, "first.txt"), "recreated");
  expect(await run("retry-cancelled-batch")).toMatchObject({ status: "ok", data: ["deleted", "deleted", "deleted"] });
  expect(await readFile(join(root, "first.txt"), "utf8")).toBe("recreated");
  expect(events).toEqual(paths);
});
