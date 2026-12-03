import { WebOkSchema } from "@fenix/platform-sdk";
import * as z from "zod/v4";
import { FILE_TRANSFER_THRESHOLD_BYTES } from "../file-transfer-contract";
import { FileUploadResponseSchema } from "./file.schema";

const size = z.number().int().gt(FILE_TRANSFER_THRESHOLD_BYTES).max(Number.MAX_SAFE_INTEGER);
/** 只公开业务限额，运行时读取以免前端构建固化配置。 */
export const FileTransferPolicyResponseSchema = WebOkSchema(
  z.object({ maxFileBytes: z.number().int().positive(), uploadTimeoutMs: z.number().int().positive() }),
);
/** 大文件初始化只接受声明长度。 */
export const FileTransferUploadRequestSchema = z.object({ size }).strict();
/** 完成请求不能指定对象 key、URL 或覆盖选项。 */
export const FileTransferCompleteRequestSchema = z.object({ path: z.string().min(1), size }).strict();
/** 完成请求复用已有文件操作幂等键，缺省时使用本次 uploadId。 */
export const FileTransferCompleteHeadersSchema = z.object({ "x-file-op-id": z.string().optional() });
/** 下载准备只接受 workspace 相对文件路径。 */
export const FileTransferDownloadRequestSchema = z.object({ path: z.string().min(1) }).strict();
/** 每次传输都重新检查环境，路由标识只负责定位。 */
export const FileTransferParamsSchema = z.object({ id: z.string().min(1) });
/** 上传标识必须是服务端创建的 UUID。 */
export const FileTransferCompleteParamsSchema = FileTransferParamsSchema.extend({ uploadId: z.uuid() });
/** 上传初始化响应。 */
export const FileTransferUploadResponseSchema = WebOkSchema(
  z.object({ uploadId: z.uuid(), uploadUrl: z.url(), expiresAt: z.iso.datetime() }),
);
/** 完成响应复用既有上传 DTO。 */
export const FileTransferCompleteResponseSchema = FileUploadResponseSchema;
/** 下载准备响应。 */
export const FileTransferDownloadResponseSchema = WebOkSchema(
  z.object({ downloadUrl: z.url(), fileName: z.string(), size, expiresAt: z.iso.datetime() }),
);
/** 文件域错误信封，不携带对象存储原始错误正文。 */
export const FileTransferErrorResponseSchema = z.object({
  error: z.object({ type: z.string(), code: z.string().optional(), message: z.string() }),
});
