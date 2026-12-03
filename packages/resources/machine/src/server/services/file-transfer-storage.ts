import { S3Client } from "bun";
import { getMachineConfig } from "../config";
import { fileTransferUrlTtlSeconds } from "./file-transfer-policy";
import { FileServiceError } from "./file-types";

/** 私有临时对象的可信 HEAD 元数据。 */
export interface TransferObjectInfo {
  size: number;
  etag: string;
}
/** Machine 专用的 S3 adapter；正文由执行端直接搬运。 */
export class FileTransferStorage {
  private readonly client: S3Client;
  private readonly ttlSeconds = fileTransferUrlTtlSeconds();
  constructor() {
    const config = getMachineConfig().fileTransfer;
    if (!config) throw new FileServiceError("未配置大文件存储，请联系管理员配置 S3", "config_error", 422);
    this.client = new S3Client(config);
  }
  /** 为单个临时对象签发指定方法的 URL。 */
  sign(key: string, method: "GET" | "PUT", contentDisposition?: string): string {
    return this.client.presign(key, {
      method,
      expiresIn: this.ttlSeconds,
      ...(contentDisposition ? { contentDisposition } : {}),
    });
  }
  /** HEAD 使用请求取消与业务截止值，避免对象存储故障占住控制请求。 */
  async head(key: string, signal: AbortSignal): Promise<TransferObjectInfo> {
    let response: Response;
    try {
      response = await fetch(this.client.presign(key, { method: "HEAD", expiresIn: this.ttlSeconds }), {
        method: "HEAD",
        signal,
        redirect: "error",
      });
    } catch {
      if (signal.aborted) throw signal.reason;
      // fetch 错误可能含签名 query，必须在 adapter 边界转换为固定安全文案。
      throw new FileServiceError("临时对象存储不可用，请重新传输", "file_service_unavailable", 503);
    }
    if (response.status === 404) throw new FileServiceError("临时文件不存在或已过期，请重新上传", "not_found", 404);
    if (!response.ok) throw new FileServiceError("临时对象存储不可用，请重新传输", "file_service_unavailable", 503);
    const length = response.headers.get("content-length");
    const size = length === null ? Number.NaN : Number(length);
    const etag = response.headers.get("etag");
    if (!Number.isSafeInteger(size) || size < 0 || !etag || etag.startsWith("W/"))
      throw new FileServiceError("临时文件元数据无效，请重新传输", "file_service_unavailable", 503);
    return { size, etag };
  }
}
