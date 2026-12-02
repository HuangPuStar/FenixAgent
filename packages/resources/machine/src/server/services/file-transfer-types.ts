import { ValidationError } from "@fenix/platform-sdk";
import { FILE_TRANSFER_MAX_BYTES, FILE_TRANSFER_THRESHOLD_BYTES } from "../../file-transfer-contract";
import { assertSafePath } from "./file-path-validator";
import type { FileWriteOptions, WriteResult } from "./file-types";

/** 服务端构造的导入指令；客户端不能提供下载 URL 或 ETag。 */
export interface FileImportParams {
  path: string;
  downloadUrl: string;
  expectedSize: number;
  expectedEtag: string;
}
/** 服务端构造的导出指令；上传 URL 只指向本次临时对象。 */
export interface FileExportParams {
  path: string;
  uploadUrl: string;
  maxBytes: number;
}
/** 搬运沿用文件操作的取消、幂等和审计上下文。 */
export interface FileTransferOptions extends Pick<FileWriteOptions, "opId" | "actorId" | "source"> {
  signal?: AbortSignal;
}
/** 导入必须返回实际提交内容的 SHA-256 版本。 */
export interface FileImportResult extends WriteResult {
  version: string;
}
/** 导出回执只携带实际源文件名与字节数。 */
export interface FileExportResult {
  name: string;
  size: number;
}
/** 大文件通道只接受大于阈值且不超过上限的整数长度。 */
export function assertTransferSize(size: number): void {
  if (!Number.isSafeInteger(size) || size <= FILE_TRANSFER_THRESHOLD_BYTES)
    throw new ValidationError("大文件传输仅支持超过 20MiB 的文件");
  if (size > FILE_TRANSFER_MAX_BYTES) throw Object.assign(new Error("单文件上限 1GiB"), { code: "EFBIG" });
}
/** 文件搬运不能把工作区根或非法路径当作单文件目标。 */
export function assertTransferPath(path: string): void {
  assertSafePath(path);
  if (!path.trim() || path.split(/[\\/]+/).every((part) => part === "" || part === "."))
    throw new ValidationError("必须指定 workspace 相对文件路径");
}
