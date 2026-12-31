import { createHash } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import { relative } from "node:path";
import {
  computeReadFingerprint,
  MAX_BATCH_DELETE_PATHS,
  matchesFileVersion,
} from "@fenix/plugin-sdk/file-delete-contract";
import { FileOpError } from "./file-operation-errors";
import { resolveAndValidate } from "./file-operation-paths";

const RECEIPT_TTL_MS = 10 * 60_000;
const MAX_COMPLETED_OPERATIONS = 1000;

interface DeleteOperation {
  targets: Map<string, { condition?: string; deletion: Promise<void> }>;
  pending: number;
  expiresAt: number;
}

const activeOperations = new Map<string, DeleteOperation>();
const completedOperations = new Map<string, DeleteOperation>();

/** Keep retries attached to the filesystem operation across file-ws reconnects. */
export async function opDelete(
  environmentId: string,
  workspace: string,
  params: Record<string, unknown>,
  opId: string | undefined,
  onDeleted: (path: string) => void,
): Promise<{ ok: true }> {
  const { path, ifMatch } = params;
  const target = typeof path === "string" ? resolveAndValidate(workspace, path) : null;
  if (!target) throw new Error("Invalid path: path traversal detected");

  if (ifMatch !== undefined && typeof ifMatch !== "string")
    throw new FileOpError("Invalid delete precondition", "validation_error", 400);

  async function removeTarget(filePath: string): Promise<void> {
    if (typeof ifMatch === "string") {
      const { size, mtimeMs } = await stat(filePath);
      const etag = computeReadFingerprint(size, mtimeMs);
      if (!matchesFileVersion(ifMatch, etag)) {
        throw new FileOpError("File version has changed", "version_conflict", 409, { etag, size, mtimeMs });
      }
    }
    await rm(filePath, { recursive: true, force: true });
  }

  const eventPath = relative(workspace, target) || ".";
  if (!opId) {
    await removeTarget(target);
    onDeleted(eventPath);
    return { ok: true };
  }

  const operationKey = createHash("sha256")
    .update(JSON.stringify([environmentId, workspace, opId]))
    .digest("hex");
  const targetKey = createHash("sha256").update(eventPath).digest("hex");
  const now = performance.now();
  for (const [key, operation] of completedOperations) {
    if (operation.expiresAt <= now) completedOperations.delete(key);
  }
  const operation: DeleteOperation = activeOperations.get(operationKey) ??
    completedOperations.get(operationKey) ?? { targets: new Map(), pending: 0, expiresAt: 0 };
  const condition = ifMatch === undefined ? undefined : createHash("sha256").update(ifMatch).digest("hex");
  const replay = operation.targets.get(targetKey);
  if (replay) {
    // 旧主服务在发帧前校验 If-Match，升级后的重试仍应复用无条件字段的原回执。
    if (replay.condition !== undefined && condition !== replay.condition)
      throw new FileOpError(
        "Delete operation ID was already used with a different precondition",
        "validation_error",
        400,
      );
    await replay.deletion;
    return { ok: true };
  }
  if (operation.targets.size >= MAX_BATCH_DELETE_PATHS) {
    throw new FileOpError("Delete operation exceeds the maximum number of targets", "validation_error", 400);
  }

  // 执行中的组不参与淘汰，同一批次也不会因路径增加而丢失早期回执。
  completedOperations.delete(operationKey);
  activeOperations.set(operationKey, operation);
  operation.pending++;

  const deletion = removeTarget(target)
    .then(
      () => {
        operation.expiresAt = performance.now() + RECEIPT_TTL_MS;
        onDeleted(eventPath);
      },
      (error: unknown) => {
        operation.targets.delete(targetKey);
        throw error;
      },
    )
    .finally(() => {
      operation.pending--;
      if (operation.pending !== 0) return;
      activeOperations.delete(operationKey);
      if (operation.expiresAt <= performance.now()) return;
      if (completedOperations.size >= MAX_COMPLETED_OPERATIONS)
        completedOperations.delete(completedOperations.keys().next().value!);
      completedOperations.set(operationKey, operation);
    });
  operation.targets.set(targetKey, { condition, deletion });
  await deletion;
  return { ok: true };
}
