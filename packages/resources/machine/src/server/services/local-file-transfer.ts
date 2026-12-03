import { NotFoundError } from "@fenix/platform-sdk";
import { publishFileChanged } from "./file-event-limiter";
import { getFileTransferPolicy } from "./file-transfer-policy";
import type {
  FileExportParams,
  FileExportResult,
  FileImportParams,
  FileImportResult,
  FileTransferOptions,
} from "./file-transfer-types";
import { resolveWorkspacePath } from "./workspace-fs";

/** 本地导入共用 SDK 的安全落盘与回执，仅首次提交发布事件。 */
export async function localImportFile(
  environmentId: string,
  params: FileImportParams,
  options?: FileTransferOptions,
): Promise<FileImportResult> {
  const resolved = await resolveWorkspacePath(environmentId, ".");
  if (!resolved) throw new NotFoundError("环境不存在");
  const { importWorkspaceFile } = await import("@fenix/plugin-sdk/workspace-file-transfer");
  const policy = getFileTransferPolicy();
  return importWorkspaceFile(resolved.workspaceDir, params, {
    ...options,
    limits: { maxBytes: policy.maxFileBytes, timeoutMs: policy.uploadTimeoutMs },
    onCommitted: () =>
      publishFileChanged(environmentId, {
        kind: "upload",
        path: params.path,
        source: options?.source ?? "user",
        ...(options?.actorId ? { actorId: options.actorId } : {}),
      }),
  });
}
/** 本地导出只打开安全流，不经过预览快照或整包二进制读取。 */
export async function localExportFile(
  environmentId: string,
  params: FileExportParams,
  options?: FileTransferOptions,
): Promise<FileExportResult> {
  const resolved = await resolveWorkspacePath(environmentId, ".");
  if (!resolved) throw new NotFoundError("环境不存在");
  const { exportWorkspaceFile } = await import("@fenix/plugin-sdk/workspace-file-transfer");
  const policy = getFileTransferPolicy();
  return exportWorkspaceFile(resolved.workspaceDir, params, {
    ...options,
    limits: { maxBytes: policy.maxFileBytes, timeoutMs: policy.uploadTimeoutMs },
  });
}
