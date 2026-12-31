import {
  exportWorkspaceFile,
  importWorkspaceFile,
  type WorkspaceFileExport,
  type WorkspaceFileImport,
  type WorkspaceFileTransferOptions,
} from "@fenix/plugin-sdk/workspace-file-transfer";
import { FileOpError, isErrnoException, mapContentError } from "./file-operation-errors";

/** Committed workspace change sent over the file WebSocket. */
export interface FileTransferChange {
  type: "file_changed";
  environment_id: string;
  path: string;
  kind: "upload" | "rename" | "delete" | "write" | "mkdir";
  to?: string;
  source: "user" | "agent" | "api";
  actor_id?: string;
}

/** Map safe transfer diagnostics without replacing legacy snapshot size messages. */
function transferFailure(error: unknown): FileOpError {
  const code = isErrnoException(error) ? error.code : undefined;
  if (code === "EFBIG") return new FileOpError("File exceeds the transfer size limit", "payload_too_large", 413);
  if (code === "FILE_TRANSFER_BUSY") return new FileOpError("Another file transfer is running", "busy", 429);
  if (code === "TRANSFER_SIZE_MISMATCH")
    return new FileOpError("Transferred file length differs from its declaration", "validation_error", 400);
  if (code === "TRANSFER_SOURCE_CHANGED")
    return new FileOpError("Source file changed during transfer; retry the transfer", "version_conflict", 409);
  if (code === "TRANSFER_HTTP_ERROR")
    return new FileOpError("Object storage transfer failed; retry the transfer", "file_service_unavailable", 503);
  if (error instanceof Error && error.name === "TimeoutError")
    return new FileOpError("File transfer timed out", "operation_timeout", 503);
  return mapContentError(error);
}

/** Validate the control DTO before passing it to the shared execution primitive. */
export async function executeFileTransfer(
  workspace: string,
  operation: "import_file" | "export_file",
  params: Record<string, unknown>,
  options: WorkspaceFileTransferOptions,
): Promise<{ name: string; size: number; path?: string; version?: string }> {
  if (
    typeof params.path !== "string" ||
    (operation === "import_file"
      ? typeof params.downloadUrl !== "string" ||
        typeof params.expectedSize !== "number" ||
        typeof params.expectedEtag !== "string"
      : typeof params.uploadUrl !== "string" || typeof params.maxBytes !== "number")
  )
    throw new FileOpError("Invalid file transfer parameters", "validation_error", 400);
  try {
    if (operation === "import_file")
      return await importWorkspaceFile(workspace, params as unknown as WorkspaceFileImport, options);
    return await exportWorkspaceFile(workspace, params as unknown as WorkspaceFileExport, options);
  } catch (error) {
    throw transferFailure(error);
  }
}
