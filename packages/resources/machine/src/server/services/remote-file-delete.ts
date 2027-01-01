import { createLogger } from "@fenix/logger";
import { DELETE_TARGET_OUTCOMES } from "@fenix/plugin-sdk/file-delete-contract";
import * as z from "zod/v4";
import { type FileOpOptions, getFileCapabilities, sendFileOpAndWait } from "../transport/file-ws-port";
import { BusyError } from "../transport/file-ws-requests";
import { assertVersionMatch } from "./file-preconditions";
import { batchDeleteOutcomeUnknown, FileServiceError } from "./file-types";
import { assertFileWsAvailable, remoteStat } from "./remote-file-service";

const logger = createLogger("remote-file-delete");
const deleteVersionSchema = z.object({ etag: z.string(), size: z.number(), mtimeMs: z.number() });

/** Replay conditional deletes at the execution point when the current connection supports it. */
export async function remoteDeleteFile(
  machineId: string,
  environmentId: string,
  path: string,
  options: FileOpOptions & { ifMatch?: string },
): Promise<void> {
  assertFileWsAvailable(machineId);
  const { ifMatch, ...transportOptions } = options;
  const supportsConditionalDelete = () =>
    Boolean(transportOptions.opId) && getFileCapabilities(machineId).conditionalDelete === true;
  let checkAtExecution = ifMatch !== undefined && supportsConditionalDelete();
  if (ifMatch !== undefined && !checkAtExecution) {
    const snapshot = await remoteStat(
      machineId,
      environmentId,
      path,
      { confirmMissingPath: true },
      transportOptions.signal,
    ).then(
      (current) => ({ current }),
      (error: unknown) => ({ error }),
    );
    // stat 可以跨连接重试，新节点应先检查回执，再处理当前版本。
    checkAtExecution = supportsConditionalDelete();
    if (!checkAtExecution) {
      if ("error" in snapshot) throw snapshot.error;
      assertVersionMatch(ifMatch, path, snapshot.current.size, snapshot.current.modifiedAt);
    }
  }

  transportOptions.signal?.throwIfAborted();
  const result = await sendFileOpAndWait(
    machineId,
    "delete",
    { path, environmentId, ...(checkAtExecution ? { ifMatch } : {}) },
    undefined,
    transportOptions,
  );
  if (result.status !== "error") return;
  if (result.errorCode === "validation_error" && result.statusCode === 400) {
    throw new FileServiceError("删除目标数量超过上限或操作条件已更改", "validation_error", 400);
  }
  if (checkAtExecution && result.errorCode === "version_conflict" && result.statusCode === 409) {
    const current = deleteVersionSchema.safeParse(result.details);
    throw new FileServiceError("文件已被修改，请刷新后重试", "version_conflict", 409, current.data);
  }
  throw new Error(result.error ?? "Remote file delete failed");
}

/** New runtimes hold one receipt group open across the entire ordered batch. */
export async function remoteDeleteBatch(
  machineId: string,
  environmentId: string,
  paths: string[],
  options: FileOpOptions & { ifMatch?: string },
): Promise<Array<string | undefined> | undefined> {
  if (!options.opId || getFileCapabilities(machineId).batchDelete !== true) return;
  const { ifMatch, ...transportOptions } = options;
  let statuses: Array<(typeof DELETE_TARGET_OUTCOMES)[number]>;
  try {
    const result = await sendFileOpAndWait(
      machineId,
      "delete_batch",
      { paths, environmentId, ...(ifMatch !== undefined ? { ifMatch } : {}) },
      120_000,
      transportOptions,
    );
    if (result.status !== "ok") throw new Error(result.errorCode ?? "Remote file batch delete failed");
    statuses = z.array(z.enum(DELETE_TARGET_OUTCOMES)).length(paths.length).parse(result.data);
  } catch (error) {
    if (error instanceof BusyError) throw error;
    logger.warn("远程批量删除结果未确认", { machineId, error });
    throw batchDeleteOutcomeUnknown();
  }
  const messages = {
    deleted: undefined,
    version_conflict: "文件已被修改，请刷新后重试",
    validation_error: "删除参数或操作条件无效",
    not_found: "文件不存在",
    file_service_unavailable: "文件服务不可用，请稍后重试",
  };
  return statuses.map((status) => messages[status]);
}
