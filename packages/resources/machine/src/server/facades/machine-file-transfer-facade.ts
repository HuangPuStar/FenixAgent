import { randomUUID } from "node:crypto";
import { createLogger } from "@fenix/logger";
import { contentDispositionAttachment } from "../http/file-download";
import { hasPathControlCharacter } from "../services/file-path-validator";
import { mapTransferError } from "../services/file-transfer-errors";
import {
  type FileTransferPolicy,
  fileTransferUrlTtlSeconds,
  getFileTransferPolicy,
} from "../services/file-transfer-policy";
import { FileTransferStorage } from "../services/file-transfer-storage";
import { assertTransferPath, assertTransferSize } from "../services/file-transfer-types";
import { FileServiceError, type UploadResult } from "../services/file-types";
import { type MachineFileActor, machineFileFacade } from "./machine-file-facade";

const logger = createLogger("file-transfer");
/** 上传初始化只暴露本次对象的 PUT 地址与有效期。 */
export interface FileUploadInitialization {
  uploadId: string;
  uploadUrl: string;
  expiresAt: string;
}
/** 下载准备返回浏览器原生下载地址，不返回文件正文。 */
export interface FileDownloadPreparation {
  downloadUrl: string;
  fileName: string;
  size: number;
  expiresAt: string;
}

function expiresAt(): string {
  return new Date(Date.now() + fileTransferUrlTtlSeconds() * 1000).toISOString();
}
/** 对象前缀只由当前授权主体和环境生成，UUID 不是授权凭据。 */
function objectKey(
  actor: MachineFileActor,
  environmentId: string,
  direction: "uploads" | "downloads",
  id: string,
): string {
  const segments = [actor.organizationId, actor.userId, environmentId];
  if (
    segments.some(
      (part) =>
        !part ||
        part === "." ||
        part === ".." ||
        part.includes("/") ||
        part.includes("\\") ||
        hasPathControlCharacter(part),
    )
  )
    throw new FileServiceError("传输上下文无效", "validation_error", 400);
  return `workspace/${segments.join("/")}/${direction}/${id}`;
}
/** 控制请求、对象 HEAD 和执行流共用一个总截止值，结束后移除监听与定时器。 */
async function transfer<T>(
  requestSignal: AbortSignal | undefined,
  environmentId: string,
  operation: string,
  transferId: string,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort(requestSignal?.reason);
  if (requestSignal?.aborted) abort();
  else requestSignal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new DOMException("Transfer timed out", "TimeoutError")),
    getFileTransferPolicy().uploadTimeoutMs,
  );
  const startedAt = Date.now();
  try {
    controller.signal.throwIfAborted();
    const result = await run(controller.signal);
    logger.info("文件传输完成", {
      transferId,
      environmentId,
      operation,
      stage: "complete",
      elapsedMs: Date.now() - startedAt,
    });
    return result;
  } catch (error) {
    const mapped = mapTransferError(error);
    logger.warn("文件传输失败", {
      transferId,
      environmentId,
      operation,
      stage: "failed",
      errorCode: mapped.type,
      elapsedMs: Date.now() - startedAt,
    });
    throw mapped;
  } finally {
    clearTimeout(timer);
    requestSignal?.removeEventListener("abort", abort);
  }
}

/** 大文件传输应用门面：每次重新授权，并在可信边界生成 key 与签名 URL。 */
export const machineFileTransferFacade = {
  /** 只公开当前额度；配置读取仍校验环境归属，不依赖 S3 是否启用。 */
  async policy(actor: MachineFileActor, environmentId: string): Promise<FileTransferPolicy> {
    await machineFileFacade.open(actor, environmentId);
    return getFileTransferPolicy();
  },
  /** 在浏览器 PUT 前确认环境权限、S3 配置和执行端能力。 */
  async initializeUpload(
    actor: MachineFileActor,
    environmentId: string,
    size: number,
  ): Promise<FileUploadInitialization> {
    const files = await machineFileFacade.open(actor, environmentId);
    try {
      assertTransferSize(size);
      const storage = new FileTransferStorage();
      await files.assertFileTransfer();
      const uploadId = randomUUID();
      return {
        uploadId,
        uploadUrl: storage.sign(objectKey(actor, environmentId, "uploads", uploadId), "PUT"),
        expiresAt: expiresAt(),
      };
    } catch (error) {
      throw mapTransferError(error);
    }
  },
  /** 复核对象实际长度，再以 HEAD 的 ETag 条件读取并原子新建目标。 */
  async completeUpload(
    actor: MachineFileActor,
    environmentId: string,
    uploadId: string,
    params: { path: string; size: number },
    requestSignal?: AbortSignal,
    opId?: string,
  ): Promise<UploadResult> {
    const files = await machineFileFacade.open(actor, environmentId);
    return transfer(requestSignal, environmentId, "import_file", uploadId, async (signal) => {
      if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(uploadId))
        throw new FileServiceError("上传标识无效", "validation_error", 400);
      assertTransferSize(params.size);
      assertTransferPath(params.path);
      const storage = new FileTransferStorage();
      await files.assertFileTransfer();
      const key = objectKey(actor, environmentId, "uploads", uploadId);
      const object = await storage.head(key, signal);
      assertTransferSize(object.size);
      if (object.size !== params.size)
        throw Object.assign(new Error("Object size mismatch"), { code: "TRANSFER_SIZE_MISMATCH" });
      const saved = await files.importFile(
        {
          path: params.path,
          downloadUrl: storage.sign(key, "GET"),
          expectedSize: object.size,
          expectedEtag: object.etag,
        },
        { signal, opId: opId ?? uploadId },
      );
      logger.info("文件导入已提交", {
        transferId: uploadId,
        environmentId,
        operation: "import_file",
        stage: "committed",
        bytes: saved.size,
      });
      return { files: [saved] };
    });
  },
  /** 执行端流式导出后 HEAD 复核，再签发带附件名称的 GET 地址。 */
  async prepareDownload(
    actor: MachineFileActor,
    environmentId: string,
    path: string,
    requestSignal?: AbortSignal,
  ): Promise<FileDownloadPreparation> {
    const files = await machineFileFacade.open(actor, environmentId);
    const downloadId = randomUUID();
    return transfer(requestSignal, environmentId, "export_file", downloadId, async (signal) => {
      assertTransferPath(path);
      const storage = new FileTransferStorage();
      await files.assertFileTransfer();
      const key = objectKey(actor, environmentId, "downloads", downloadId);
      const saved = await files.exportFile(
        { path, uploadUrl: storage.sign(key, "PUT"), maxBytes: getFileTransferPolicy().maxFileBytes },
        { signal, opId: downloadId },
      );
      assertTransferSize(saved.size);
      const object = await storage.head(key, signal);
      if (object.size !== saved.size)
        throw Object.assign(new Error("Object size mismatch"), { code: "TRANSFER_SIZE_MISMATCH" });
      logger.info("文件导出已核验", {
        transferId: downloadId,
        environmentId,
        operation: "export_file",
        stage: "verified",
        bytes: saved.size,
      });
      return {
        downloadUrl: storage.sign(key, "GET", contentDispositionAttachment(saved.name)),
        fileName: saved.name,
        size: saved.size,
        expiresAt: expiresAt(),
      };
    });
  },
};
