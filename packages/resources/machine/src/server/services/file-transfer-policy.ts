import { getMachineConfig } from "../config";
import { FileServiceError } from "./file-types";

/** Authenticated clients receive only the current business policy, never storage credentials. */
export interface FileTransferPolicy {
  maxFileBytes: number;
  uploadTimeoutMs: number;
}

/** Read the startup snapshot owned by Machine, shared by all Web upload paths. */
export function getFileTransferPolicy(): FileTransferPolicy {
  const config = getMachineConfig();
  return { maxFileBytes: config.fileTransferMaxBytes, uploadTimeoutMs: config.fileTransferTimeoutMs };
}

/** Reject the whole upload before writing any file when the business size ceiling is exceeded. */
export function assertBusinessFileSize(size: number): void {
  if (!Number.isSafeInteger(size) || size < 0) throw new FileServiceError("文件长度无效", "validation_error", 400);
  const { maxFileBytes } = getFileTransferPolicy();
  if (size > maxFileBytes)
    throw new FileServiceError(`单文件上限 ${maxFileBytes / 1_048_576}MiB`, "payload_too_large", 413);
}

/** 签名覆盖本段传输预算，并保留请求调度余量。 */
export function fileTransferUrlTtlSeconds(): number {
  return Math.ceil(getFileTransferPolicy().uploadTimeoutMs / 1000) + 300;
}
