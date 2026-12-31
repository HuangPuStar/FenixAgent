import { createHash } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import {
  computeReadFingerprint,
  type DeleteTargetOutcome,
  MAX_BATCH_DELETE_PATHS,
  matchesFileVersion,
} from "@fenix/plugin-sdk/file-delete-contract";
import { resolveWorkspaceFileParent } from "@fenix/plugin-sdk/secure-workspace-upload";
import { FileOpError, isErrnoException } from "./file-operation-errors";
import { resolveAndValidate } from "./file-operation-paths";

const RECEIPT_TTL_MS = 10 * 60_000;
const MAX_COMPLETED_OPERATIONS = 1000;

interface DeleteOperation {
  targets: Map<string, { condition?: string; deletion: Promise<void> }>;
  pending: number;
  expiresAt: number;
  committed: boolean;
}

const activeOperations = new Map<string, DeleteOperation>();
const completedOperations = new Map<string, DeleteOperation>();
let beforeBatchTargetForTest: ((path: string) => Promise<void>) | undefined;

/** Pause a particular delete to verify group retention while unrelated operations finish. */
export function setDeleteBatchBeforeTargetHookForTest(hook?: (path: string) => Promise<void>): void {
  beforeBatchTargetForTest = hook;
}

/** An active execution may span several filesystem calls and must hold the group throughout. */
async function withDeleteOperation<T>(
  environmentId: string,
  workspace: string,
  opId: string | undefined,
  execute: (operation?: DeleteOperation) => Promise<T>,
): Promise<T> {
  if (!opId) return execute();

  const key = createHash("sha256")
    .update(JSON.stringify([environmentId, workspace, opId]))
    .digest("hex");
  const now = performance.now();
  for (const [receiptKey, operation] of completedOperations) {
    if (operation.expiresAt <= now) completedOperations.delete(receiptKey);
  }
  const operation: DeleteOperation = activeOperations.get(key) ??
    completedOperations.get(key) ?? { targets: new Map(), pending: 0, expiresAt: 0, committed: false };
  completedOperations.delete(key);
  activeOperations.set(key, operation);
  operation.pending++;

  try {
    return await execute(operation);
  } finally {
    operation.pending--;
    if (operation.pending === 0) {
      activeOperations.delete(key);
      const finishedAt = performance.now();
      if (operation.committed) {
        operation.expiresAt = finishedAt + RECEIPT_TTL_MS;
        operation.committed = false;
      }
      if (operation.expiresAt > finishedAt) {
        if (completedOperations.size >= MAX_COMPLETED_OPERATIONS)
          completedOperations.delete(completedOperations.keys().next().value!);
        completedOperations.set(key, operation);
      }
    }
  }
}

function parseIfMatch(value: unknown): string | undefined {
  if (value !== undefined && typeof value !== "string")
    throw new FileOpError("Invalid delete precondition", "validation_error", 400);
  return value;
}

async function deleteTarget(
  workspace: string,
  path: unknown,
  ifMatch: string | undefined,
  onDeleted: (path: string) => void,
  operation?: DeleteOperation,
  batch?: { signal: AbortSignal },
): Promise<void> {
  const target = typeof path === "string" ? resolveAndValidate(workspace, path) : null;
  const requested = target && relative(workspace, target);
  if (!requested) throw new FileOpError("Invalid delete target", "validation_error", 400);

  async function removeTarget(eventPath: string): Promise<void> {
    // Resolve only the parent so deleting a final symlink still removes the link itself.
    const actual = await resolveWorkspaceFileParent(workspace, eventPath);
    const filePath = join(workspace, actual);
    if (ifMatch !== undefined) {
      const { size, mtimeMs } = await stat(filePath);
      const etag = computeReadFingerprint(size, mtimeMs);
      if (!matchesFileVersion(ifMatch, etag))
        throw new FileOpError("File version has changed", "version_conflict", 409, { etag, size, mtimeMs });
    }
    batch?.signal.throwIfAborted();
    await rm(filePath, { recursive: true, force: true });
    onDeleted(eventPath);
    if (actual !== eventPath) onDeleted(actual);
  }

  if (!operation) return removeTarget(requested);

  const key = createHash("sha256").update(requested).digest("hex");
  const condition = ifMatch === undefined ? undefined : createHash("sha256").update(ifMatch).digest("hex");
  const replay = operation.targets.get(key);
  if (replay) {
    // 旧主服务在发帧前校验 If-Match，升级后的重试仍应复用无条件字段的原回执。
    if (replay.condition !== undefined && condition !== replay.condition)
      throw new FileOpError(
        "Delete operation ID was already used with a different precondition",
        "validation_error",
        400,
      );
    return replay.deletion;
  }
  if (operation.targets.size >= MAX_BATCH_DELETE_PATHS) {
    if (batch) throw new FileOpError("Delete operation exceeds the maximum number of targets", "validation_error", 400);
    // 旧主服务未声明批次边界，超额单帧保留原执行语义，已有回执继续有效。
    return removeTarget(requested);
  }

  const deletion = removeTarget(requested).then(
    () => {
      operation.committed = true;
    },
    (error: unknown) => {
      operation.targets.delete(key);
      throw error;
    },
  );
  operation.targets.set(key, { condition, deletion });
  await deletion;
}

/** Single-target delete uses the same receipts as the batch path across mixed server versions. */
export async function opDelete(
  environmentId: string,
  workspace: string,
  params: Record<string, unknown>,
  opId: string | undefined,
  onDeleted: (path: string) => void,
): Promise<{ ok: true }> {
  const ifMatch = parseIfMatch(params.ifMatch);
  await withDeleteOperation(environmentId, workspace, opId, (operation) =>
    deleteTarget(workspace, params.path, ifMatch, onDeleted, operation),
  );
  return { ok: true };
}

/** Hold the delete receipts for the entire ordered machine request, including between targets. */
export async function opDeleteBatch(
  environmentId: string,
  workspace: string,
  params: Record<string, unknown>,
  opId: string | undefined,
  signal: AbortSignal,
  onDeleted: (path: string) => void,
): Promise<DeleteTargetOutcome[]> {
  const { paths } = params;
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_BATCH_DELETE_PATHS)
    throw new FileOpError("Invalid batch delete targets", "validation_error", 400);
  const ifMatch = parseIfMatch(params.ifMatch);

  return withDeleteOperation(environmentId, workspace, opId, async (operation) => {
    const outcomes: DeleteTargetOutcome[] = [];
    for (const path of paths) {
      if (signal.aborted) throw new FileOpError("Batch delete cancelled", "operation_timeout", 503);
      try {
        if (beforeBatchTargetForTest && typeof path === "string") await beforeBatchTargetForTest(path);
        signal.throwIfAborted();
        await deleteTarget(workspace, path, ifMatch, onDeleted, operation, { signal });
        outcomes.push("deleted");
      } catch (error) {
        if (signal.aborted) throw new FileOpError("Batch delete cancelled", "operation_timeout", 503);
        if (error instanceof FileOpError && error.errorCode === "version_conflict") outcomes.push("version_conflict");
        else if (error instanceof FileOpError && error.errorCode === "validation_error")
          outcomes.push("validation_error");
        else if (isErrnoException(error) && error.code === "ENOENT") outcomes.push("not_found");
        else {
          console.error("[file-op] batch delete target failed", error);
          outcomes.push("file_service_unavailable");
        }
      }
    }
    return outcomes;
  });
}
