import { ApiError, request, UPLOAD_TIMEOUT_MS, unwrap } from "@fenix/web-runtime/api/request";
import { FILE_TRANSFER_THRESHOLD_BYTES } from "../../src/file-transfer-contract";
import { randomUUID } from "../lib/random-uuid";
import { type FileTransferPolicy, fileTransferControlTimeout, readFileTransferPolicy } from "./file-transfer-policy";

/** 原文件通道每批总大小上限。 */
export const MAX_UPLOAD_BATCH_SIZE_BYTES = FILE_TRANSFER_THRESHOLD_BYTES;
const USER_UPLOAD_DIRECTORY = "user";
// request() 不暴露 HTTP 状态，只接受领域契约中确定的拒绝码；其余 complete 错误均保守保留未知结果。
const DEFINITE_UPLOAD_REJECTIONS = new Set([
  "path_conflict",
  "version_conflict",
  "validation_error",
  "payload_too_large",
  "forbidden",
  "not_found",
  "busy",
  "VALIDATION_ERROR",
  "UNAUTHORIZED",
  "NOT_FOUND",
]);

/** 文件上传响应 */
export interface FileUploadResponse {
  files: Array<{ name: string; path: string; size: number; version?: string }>;
}

/** 文件上传请求参数。 */
export interface UploadFilesOptions {
  overwrite?: boolean;
  fileConditions?: Array<{ expectedVersion?: string }>;
  /** Reuse this ID when retrying a request with the same files and conditions. */
  opId?: string;
  targetDir?: string;
  relativePaths?: string[];
  onProgress?: (percent: number) => void;
  /** 每批字节发送结束后等待落盘，供加权进度保留 saving 语义。 */
  onSaving?: (saving: boolean) => void;
  /** 仅浏览器向 OSS 发送正文期间允许用户取消，不涵盖执行端保存。 */
  onCancellableChange?: (cancellable: boolean) => void;
  signal?: AbortSignal;
}

/** 顺序传输批次；大文件独占批次，小文件合计不超过原通道预算。 */
interface UploadBatch {
  files: File[];
  relativePaths?: string[];
  size: number;
}

/** 按总字节数分批并保留文件与目录相对路径的索引对应关系。 */
export function createUploadBatches(files: File[], relativePaths?: string[]): UploadBatch[] {
  const batches: UploadBatch[] = [];
  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    const last = batches.at(-1);
    if (!last || last.size > MAX_UPLOAD_BATCH_SIZE_BYTES || last.size + file.size > MAX_UPLOAD_BATCH_SIZE_BYTES) {
      batches.push({
        files: [file],
        relativePaths: relativePaths ? [relativePaths[index] ?? file.name] : undefined,
        size: file.size,
      });
    } else {
      last.files.push(file);
      last.relativePaths?.push(relativePaths?.[index] ?? file.name);
      last.size += file.size;
    }
  }
  return batches;
}

/** 构造统一上传表单，文件夹层级仅通过 relativePaths 表达。 */
export function buildUploadFormData(
  files: File[],
  relativePaths?: string[],
  fileConditions?: Array<{ expectedVersion?: string }>,
): FormData {
  const formData = new FormData();
  for (const file of files) formData.append("files", file);
  if (relativePaths) formData.append("relativePaths", JSON.stringify(relativePaths));
  if (fileConditions) formData.append("fileConditions", JSON.stringify(fileConditions));
  return formData;
}

/**
 * 统一上传 workspace 文件。普通上传复用 request；需要进度时在 API 层封装 XHR，
 * 组件不得自行拼 URL、FormData、opId 或处理响应协议。
 */
export async function uploadFiles(
  environmentId: string,
  files: File[],
  options: UploadFilesOptions = {},
): Promise<FileUploadResponse> {
  options.signal?.throwIfAborted();
  let policy: FileTransferPolicy;
  try {
    policy = await readFileTransferPolicy(environmentId, options.signal);
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof ApiError && files.length > 0)
      throw new ApiError(error.message, error.code, {
        completedFiles: [],
        failedFile: uploadTargetPath(files[0], options),
        remainingFiles: files.slice(1).map((file, index) => uploadTargetPath(file, options, index + 1)),
      });
    throw error;
  }
  const oversized = files.findIndex((file) => file.size > policy.maxFileBytes);
  if (oversized >= 0)
    throw new ApiError("", "payload_too_large", {
      maxBytes: policy.maxFileBytes,
      completedFiles: [],
      failedFile: uploadTargetPath(files[oversized], options, oversized),
      remainingFiles: files.flatMap((file, index) =>
        index === oversized ? [] : [uploadTargetPath(file, options, index)],
      ),
    });
  if (options.overwrite && files.some((file) => file.size > MAX_UPLOAD_BATCH_SIZE_BYTES))
    throw new ApiError("", "large_file_overwrite");
  const batches = createUploadBatches(files, options.relativePaths);
  const result: FileUploadResponse = { files: [] };
  const totalSize = Math.max(
    1,
    files.reduce((sum, file) => sum + file.size, 0),
  );
  let uploadedSize = 0;
  let offset = 0;
  for (const [index, batch] of batches.entries()) {
    options.signal?.throwIfAborted();
    options.onSaving?.(false);
    const batchOptions: UploadFilesOptions = {
      ...options,
      relativePaths: batch.relativePaths,
      fileConditions: options.fileConditions?.slice(offset, offset + batch.files.length),
      opId: batches.length > 1 && options.opId ? `${options.opId}:${index}` : options.opId,
      onProgress: options.onProgress
        ? (percent) => {
            if (options.signal?.aborted) return;
            const overall = Math.round(((uploadedSize + (batch.size * percent) / 100) / totalSize) * 100);
            options.onProgress?.(percent === 100 && index === batches.length - 1 ? overall : Math.min(99, overall));
            options.onSaving?.(percent === 100);
          }
        : undefined,
    };
    try {
      const response =
        batch.size > MAX_UPLOAD_BATCH_SIZE_BYTES
          ? await uploadLargeFile(environmentId, batch.files[0], batchOptions, policy)
          : await uploadSmallFiles(environmentId, batch.files, batchOptions);
      options.signal?.throwIfAborted();
      result.files.push(...response.files);
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error instanceof ApiError && (batches.length > 1 || batch.size > MAX_UPLOAD_BATCH_SIZE_BYTES)) {
        const details = typeof error.data === "object" && error.data !== null ? error.data : {};
        const completedFiles =
          "completedFiles" in details && Array.isArray(details.completedFiles) ? details.completedFiles : [];
        const remainingFiles =
          "remainingFiles" in details && Array.isArray(details.remainingFiles) ? details.remainingFiles : [];
        const uncertainFiles =
          "uncertainFiles" in details && Array.isArray(details.uncertainFiles) ? details.uncertainFiles : undefined;
        const summary: Record<string, unknown> = { ...details };
        if (uncertainFiles !== undefined) delete summary.failedFile;
        const failedFile =
          uncertainFiles !== undefined
            ? undefined
            : "failedFile" in details && typeof details.failedFile === "string"
              ? details.failedFile
              : batch.files.length === 1
                ? uploadTargetPath(batch.files[0], batchOptions)
                : undefined;
        throw new ApiError(error.message, error.code, {
          ...summary,
          ...(failedFile !== undefined ? { failedFile } : {}),
          completedFiles: [...result.files, ...(uncertainFiles !== undefined ? [] : completedFiles)],
          remainingFiles: [
            ...remainingFiles,
            ...files
              .slice(offset + batch.files.length)
              .map((file, remainingIndex) =>
                uploadTargetPath(file, options, offset + batch.files.length + remainingIndex),
              ),
          ],
        });
      }
      throw error;
    }
    offset += batch.files.length;
    uploadedSize += batch.size;
  }
  return result;
}

/** complete 接收完整 workspace 路径，目录层级仍只取自上传入口的 relativePaths。 */
function uploadTargetPath(file: File, options: UploadFilesOptions, index = 0): string {
  const directory = options.targetDir?.replace(/^\/+|\/+$/g, "");
  const path = options.relativePaths?.[index] ?? file.name;
  return directory ? `${directory}/${path}` : path;
}

/** 浏览器 PUT 与执行端落盘必须串行，取消任一阶段后不得进入下阶段。 */
async function uploadLargeFile(
  environmentId: string,
  file: File,
  options: UploadFilesOptions,
  policy: FileTransferPolicy,
): Promise<FileUploadResponse> {
  const base = `/web/environments/${encodeURIComponent(environmentId)}/file-uploads`;
  const initialized = await unwrap(
    request<{ uploadId: string; uploadUrl: string; expiresAt: string }>(base, {
      method: "POST",
      body: { size: file.size },
      signal: options.signal,
      timeout: fileTransferControlTimeout(policy),
    }),
  );
  options.signal?.throwIfAborted();
  options.onCancellableChange?.(true);
  try {
    await putTransferObject(initialized.uploadUrl, file, options, policy.uploadTimeoutMs);
  } finally {
    options.onCancellableChange?.(false);
  }
  options.signal?.throwIfAborted();
  options.onSaving?.(true);
  try {
    const result = await unwrap(
      request<FileUploadResponse>(`${base}/${encodeURIComponent(initialized.uploadId)}/complete`, {
        method: "POST",
        body: { path: uploadTargetPath(file, options), size: file.size },
        opId: options.opId,
        signal: options.signal,
        timeout: fileTransferControlTimeout(policy),
      }),
    );
    options.signal?.throwIfAborted();
    return result;
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof ApiError && !DEFINITE_UPLOAD_REJECTIONS.has(error.code)) {
      throw withUncertainUploadOutcome(error, [uploadTargetPath(file, options)]);
    }
    throw error;
  }
}

/** S3 使用匿名签名 PUT；仅响应状态可确认成功，不消费可能带签名信息的错误正文。 */
function putTransferObject(url: string, file: File, options: UploadFilesOptions, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    const settle = (callback: () => void) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", abort);
      callback();
    };
    const abort = () => {
      xhr.abort();
      settle(() => reject(new DOMException("Upload cancelled", "AbortError")));
    };
    xhr.upload.onprogress = (event) => {
      if (!settled && !options.signal?.aborted && event.lengthComputable) {
        const percent = uploadProgressPercent(event.loaded, event.total);
        if (percent === 100) options.onCancellableChange?.(false);
        options.onProgress?.(percent);
      }
    };
    xhr.onload = () =>
      settle(() =>
        xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new ApiError("", "TRANSFER_HTTP_ERROR")),
      );
    xhr.onerror = () => settle(() => reject(new ApiError("", "NETWORK_ERROR")));
    xhr.ontimeout = () => settle(() => reject(new ApiError("", "NETWORK_ERROR")));
    xhr.onabort = () => settle(() => reject(new DOMException("Upload cancelled", "AbortError")));
    xhr.open("PUT", url);
    xhr.timeout = timeoutMs;
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) {
      abort();
      return;
    }
    xhr.send(file);
  });
}

async function uploadSmallFiles(
  environmentId: string,
  files: File[],
  options: UploadFilesOptions,
): Promise<FileUploadResponse> {
  try {
    return await sendSmallFiles(environmentId, files, options);
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof ApiError && !DEFINITE_UPLOAD_REJECTIONS.has(error.code)) {
      throw withUncertainUploadOutcome(
        error,
        files.map((file, index) => uploadTargetPath(file, options, index)),
      );
    }
    throw error;
  }
}

/** 普通 POST 与 complete 都可能在提交后丢失回执，只携带已确认之外的待核实文件。 */
function withUncertainUploadOutcome(error: ApiError, paths: string[]): ApiError {
  const details: Record<string, unknown> =
    typeof error.data === "object" && error.data !== null ? { ...error.data } : {};
  if (
    Array.isArray(details.completedFiles) &&
    typeof details.failedFile === "string" &&
    Array.isArray(details.remainingFiles)
  )
    return error;
  delete details.failedFile;
  return new ApiError(error.message, error.code, {
    ...details,
    completedFiles: [],
    uncertainFiles: paths,
    remainingFiles: [],
  });
}

async function sendSmallFiles(
  environmentId: string,
  files: File[],
  options: UploadFilesOptions,
): Promise<FileUploadResponse> {
  const formData = buildUploadFormData(files, options.relativePaths, options.fileConditions);
  if (!options.onProgress) {
    return unwrap(
      request<FileUploadResponse>(buildUploadUrl(environmentId, options.targetDir, options.overwrite), {
        method: "POST",
        body: formData,
        timeout: UPLOAD_TIMEOUT_MS,
        opId: options.opId ?? randomUUID(),
        signal: options.signal,
      }),
    );
  }

  return new Promise<FileUploadResponse>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;
    const cleanup = () => options.signal?.removeEventListener("abort", abort);
    const settle = (callback: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback();
    };
    const abort = () => {
      xhr.abort();
      settle(() => reject(new DOMException("Upload cancelled", "AbortError")));
    };

    xhr.upload.onprogress = (event) => {
      if (!settled && !options.signal?.aborted && event.lengthComputable)
        options.onProgress?.(uploadProgressPercent(event.loaded, event.total));
    };
    xhr.onload = () => {
      let payload: {
        success?: boolean;
        data?: FileUploadResponse;
        error?: { code?: string; type?: string; message?: string };
      } = {};
      try {
        payload = JSON.parse(xhr.responseText) as typeof payload;
        if (typeof payload !== "object" || payload === null || Array.isArray(payload))
          throw new TypeError("Invalid upload response");
      } catch {
        settle(() => reject(new ApiError(`请求失败 (${xhr.status})`, xhr.status >= 500 ? "SERVER_ERROR" : "UNKNOWN")));
        return;
      }
      if (xhr.status >= 200 && xhr.status < 300 && payload.success && payload.data) {
        settle(() => resolve(payload.data!));
        return;
      }
      settle(() =>
        reject(
          new ApiError(
            payload.error?.message ?? `请求失败 (${xhr.status})`,
            payload.error?.code ?? payload.error?.type ?? "UNKNOWN",
            payload.data,
          ),
        ),
      );
    };
    xhr.onerror = () => settle(() => reject(new ApiError("网络异常，请检查连接", "NETWORK_ERROR")));
    xhr.onabort = () => settle(() => reject(new DOMException("Upload cancelled", "AbortError")));
    xhr.timeout = UPLOAD_TIMEOUT_MS;
    xhr.ontimeout = () => settle(() => reject(new ApiError("请求超时", "NETWORK_ERROR")));
    xhr.open("POST", buildUploadUrl(environmentId, options.targetDir, options.overwrite));
    xhr.withCredentials = true;
    xhr.setRequestHeader("x-file-op-id", options.opId ?? randomUUID());
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) {
      abort();
      return;
    }
    xhr.send(formData);
  });
}

/** 只有实际发送完全部字节才允许 100%，否则四舍五入会提前切入 saving。 */
function uploadProgressPercent(loaded: number, total: number): number {
  return loaded >= total ? 100 : Math.min(99, Math.max(0, Math.round((loaded / total) * 100)));
}

/** 将文件名转换为 Chat 用户文件区域中的 workspace 相对路径。 */
export function getChatUploadPath(fileName: string): string {
  return `${USER_UPLOAD_DIRECTORY}/${fileName}`;
}

/** Chat 三类上传入口的唯一 API：目标目录固定为 workspace 的 user/ 用户文件区域。 */
export function uploadChatFiles(environmentId: string, files: File[]): Promise<FileUploadResponse> {
  return uploadFiles(environmentId, files, { targetDir: USER_UPLOAD_DIRECTORY });
}

/** 将 workspace 相对路径编码为 URL path，同时保留目录分隔符。 */
export function encodeWorkspaceUrlPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/**
 * 拼接文件上传 URL（/web/environments/:id/fs 子路径）。
 *
 * Elysia splat 路由不匹配空段：targetDir 为空（上传到 workspace 根）时必须保留尾斜杠
 * （以 /fs/ 结尾而非 /fs），否则后端返回 404。非空路径逐段编码，避免 `#` 等合法
 * 文件名字符被浏览器解释为 URL fragment；路径是否合法仍由服务端统一校验。
 * @param id - 环境 ID
 * @param targetDir - 目标目录（相对于 workspace 根），缺省或空串表示 workspace 根
 */
export function buildUploadUrl(id: string, targetDir?: string, overwrite?: boolean): string {
  const dir = targetDir ? encodeWorkspaceUrlPath(targetDir.replace(/^\/+/, "")) : "";
  return `/web/environments/${encodeURIComponent(id)}/fs/${dir}${overwrite !== undefined ? `?overwrite=${overwrite}` : ""}`;
}
