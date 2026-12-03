import { ApiError, request, unwrap } from "@fenix/web-runtime/api/request";
import { FILE_TRANSFER_THRESHOLD_BYTES } from "../../src/file-transfer-contract";
import { fileTransferControlTimeout, readFileTransferPolicy } from "./file-transfer-policy";
import { encodeWorkspaceUrlPath } from "./file-uploads";

/** 目录 ZIP 下载可能包含较多文件，超时与远程 file_op 上限对齐。 */
const DOWNLOAD_TIMEOUT_MS = 120_000;

/** 下载文件或目录 ZIP；调用方持有 signal 以在组件卸载或切换环境时释放连接。 */
export async function downloadWorkspacePath(
  environmentId: string,
  path: string,
  directory: boolean,
  signal?: AbortSignal,
): Promise<Blob> {
  const url = directory
    ? `/web/environments/${encodeURIComponent(environmentId)}/fs/download-zip?${new URLSearchParams({ path })}`
    : `/web/environments/${encodeURIComponent(environmentId)}/fs/${encodeWorkspaceUrlPath(path)}?mode=binary`;
  const timeoutSignal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const response = await fetch(url, { credentials: "include", signal: requestSignal });
  if (!response.ok) {
    let message: string | undefined;
    try {
      const payload = (await response.json()) as { error?: string | { message?: string } };
      message = typeof payload.error === "string" ? payload.error : payload.error?.message;
    } catch {
      // 非 JSON 响应使用本地化的调用方兜底文案。
    }
    throw new ApiError(message ?? "", response.status >= 500 ? "SERVER_ERROR" : "UNKNOWN");
  }
  if (!directory && response.headers.get("x-file-type") !== "binary") {
    throw new ApiError("", "INVALID_RESPONSE");
  }
  return response.blob();
}

/** 下载准备结果；大文件的实际传输由浏览器下载管理器负责。 */
interface PreparedDownload {
  downloadUrl: string;
  fileName: string;
  size: number;
  expiresAt: string;
}

/** request() 会归一取消错误；下载任务在解包前恢复调用方的取消语义。 */
async function downloadRequest<T>(url: string, options: NonNullable<Parameters<typeof request>[1]>): Promise<T> {
  const response = await request<T>(url, options);
  options.signal?.throwIfAborted();
  return unwrap(Promise.resolve(response));
}

/**
 * 按树元数据分流下载；缺失大小时只列父目录查大小，不读取文件正文。
 * 小文件和目录 ZIP 沿用 Blob 下载，大文件只触发签名 URL 的浏览器原生下载。
 */
export async function startWorkspaceDownload(
  environmentId: string,
  path: string,
  directory: boolean,
  signal?: AbortSignal,
  knownSize?: number,
): Promise<"native" | "blob"> {
  signal?.throwIfAborted();
  let size = knownSize;
  if (!directory && size === undefined) {
    const separator = path.lastIndexOf("/");
    const parent = separator < 0 ? "" : path.slice(0, separator);
    const name = path.slice(separator + 1);
    const result = await downloadRequest<{ entries: Array<{ name: string; type: "file" | "dir"; size: number }> }>(
      "/web/environments/:id/fs",
      {
        params: { id: environmentId },
        query: parent ? { path: parent } : undefined,
        signal,
      },
    );
    signal?.throwIfAborted();
    const entry = result.entries.find((item) => item.name === name && item.type === "file");
    if (!entry || !Number.isFinite(entry.size) || entry.size < 0) throw new ApiError("", "NOT_FOUND");
    size = entry.size;
  }
  const fallbackName = path.split("/").filter(Boolean).pop() ?? "download";
  let fileName = directory ? `${fallbackName}.zip` : fallbackName;
  let href: string;
  const native = !directory && size !== undefined && size > FILE_TRANSFER_THRESHOLD_BYTES;
  if (native) {
    const policy = await readFileTransferPolicy(environmentId, signal);
    const prepared = await downloadRequest<PreparedDownload>("/web/environments/:id/file-downloads", {
      method: "POST",
      params: { id: environmentId },
      body: { path },
      signal,
      timeout: fileTransferControlTimeout(policy),
    });
    signal?.throwIfAborted();
    href = prepared.downloadUrl;
    fileName = prepared.fileName;
  } else {
    const blob = await downloadWorkspacePath(environmentId, path, directory, signal);
    signal?.throwIfAborted();
    href = URL.createObjectURL(blob);
  }
  const anchor = document.createElement("a");
  try {
    anchor.href = href;
    anchor.download = fileName;
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    if (!native) URL.revokeObjectURL(href);
  }
  return native ? "native" : "blob";
}
