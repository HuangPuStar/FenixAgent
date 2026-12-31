import * as z from "zod/v4";
import { type FileOpOptions, getFileCapabilities, sendFileOpAndWait } from "../transport/file-ws-port";
import { assertVersionMatch } from "./file-preconditions";
import { FileServiceError } from "./file-types";
import { assertFileWsAvailable, remoteStat } from "./remote-file-service";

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
    const snapshot = await remoteStat(machineId, environmentId, path).then(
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
