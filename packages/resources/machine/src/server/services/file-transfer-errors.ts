import { createLogger } from "@fenix/logger";
import { AppError } from "@fenix/platform-sdk";
import { FileServiceError } from "./file-types";

const logger = createLogger("file-transfer");
/** 隔离外部 HTTP 错误正文，按稳定代码给出可重试或可操作的错误。 */
export function mapTransferError(error: unknown): FileServiceError {
  if (error instanceof FileServiceError) return error;
  if (error instanceof AppError && error.statusCode === 400)
    return new FileServiceError(error.message, "validation_error", 400);
  const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
  if (code === "EEXIST" || code === "path_conflict" || code === "ENOTEMPTY")
    return new FileServiceError("目标文件已存在，未覆盖原内容，请修改名称后重试", "path_conflict", 409);
  if (code === "FILE_TRANSFER_BUSY" || code === "busy")
    return new FileServiceError("文件传输繁忙，请稍后重试", "busy", 429);
  if (code === "EFBIG" || code === "payload_too_large")
    return new FileServiceError("文件超过当前服务或执行机器的传输上限，请检查配置", "payload_too_large", 413);
  if (code === "TRANSFER_SOURCE_CHANGED" || code === "version_conflict")
    return new FileServiceError("传输源已变化，请重新传输", "version_conflict", 409);
  if (code === "TRANSFER_SIZE_MISMATCH")
    return new FileServiceError("文件长度校验失败，请重新传输", "validation_error", 400);
  if (["OPERATION_CONFLICT", "EINVAL", "EISDIR", "ELOOP", "ENOTDIR", "validation_error"].includes(code ?? ""))
    return new FileServiceError("文件路径或操作标识无效，请检查后重试", "validation_error", 400);
  if (code === "ENOENT" || code === "not_found") return new FileServiceError("源文件或目录不存在", "not_found", 404);
  if (code === "EACCES" || code === "EPERM") return new FileServiceError("没有文件访问权限", "forbidden", 403);
  if (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name))
    return new FileServiceError("文件传输已取消或超时，请重新传输", "file_service_unavailable", 503);
  // 远程错误码同样不可信，只记录已知诊断分类，避免签名被伪装成 code 写入日志。
  const diagnosticCode = ["TRANSFER_HTTP_ERROR", "ENOSPC", "EIO", "ECONNRESET", "ETIMEDOUT"].includes(code ?? "")
    ? code
    : "UNKNOWN";
  logger.error("文件传输失败", { code: diagnosticCode });
  return new FileServiceError("文件传输失败，请检查存储或机器连接后重试", "file_service_unavailable", 503);
}
