import { type FileOpResult, getFileCapabilities, sendFileOpAndWait } from "../transport/file-ws-port";
import { getFileTransferPolicy } from "./file-transfer-policy";
import type {
  FileExportParams,
  FileExportResult,
  FileImportParams,
  FileImportResult,
  FileTransferOptions,
} from "./file-transfer-types";
import { FileServiceError } from "./file-types";

/** 只允许当前连接明确支持的大文件能力；旧节点不退回 Base64。 */
export function assertRemoteTransferCapability(machineId: string): void {
  if (getFileCapabilities(machineId).s3Transfer !== true)
    throw new FileServiceError("远程机器不支持大文件传输，请升级运行时后重试", "file_service_unavailable", 503);
}
/** 搬运失败按错误码转换，绝不传播机器端可能含签名 URL 的错误正文。 */
function unwrapTransferResult(result: FileOpResult): Record<string, unknown> {
  if (result.status === "error") {
    throw Object.assign(new Error("文件搬运失败"), { code: result.errorCode ?? "TRANSFER_HTTP_ERROR" });
  }
  if (result.status !== "ok" || !result.data || typeof result.data !== "object")
    throw new FileServiceError("远程机器返回了无效的传输结果", "file_service_unavailable", 503);
  return result.data as Record<string, unknown>;
}
/** 远程导入沿用 file_op，保持条件对象读取与幂等审计字段。 */
export async function remoteImportFile(
  machineId: string,
  environmentId: string,
  params: FileImportParams,
  options?: FileTransferOptions,
): Promise<FileImportResult> {
  assertRemoteTransferCapability(machineId);
  const data = unwrapTransferResult(
    await sendFileOpAndWait(
      machineId,
      "import_file",
      { ...params, environmentId },
      getFileTransferPolicy().uploadTimeoutMs,
      options,
    ),
  );
  if (
    data.path !== params.path ||
    data.name !== params.path.split(/[\\/]/).at(-1) ||
    data.size !== params.expectedSize ||
    typeof data.version !== "string" ||
    !/^[a-f0-9]{64}$/.test(data.version)
  )
    throw new FileServiceError("远程机器返回了无效的导入结果", "file_service_unavailable", 503);
  return { path: params.path, name: String(data.name), size: params.expectedSize, version: data.version };
}
/** 远程导出只返回可信元数据，临时对象还需由 Facade HEAD 复核。 */
export async function remoteExportFile(
  machineId: string,
  environmentId: string,
  params: FileExportParams,
  options?: FileTransferOptions,
): Promise<FileExportResult> {
  assertRemoteTransferCapability(machineId);
  const data = unwrapTransferResult(
    await sendFileOpAndWait(
      machineId,
      "export_file",
      { ...params, environmentId },
      getFileTransferPolicy().uploadTimeoutMs,
      options,
    ),
  );
  if (
    typeof data.name !== "string" ||
    data.name !== params.path.split(/[\\/]/).at(-1) ||
    typeof data.size !== "number" ||
    !Number.isSafeInteger(data.size) ||
    data.size < 0 ||
    data.size > params.maxBytes
  )
    throw new FileServiceError("远程机器返回了无效的导出结果", "file_service_unavailable", 503);
  return { name: data.name, size: data.size };
}
