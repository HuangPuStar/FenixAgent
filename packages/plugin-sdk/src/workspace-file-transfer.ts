import { basename } from "node:path";
import { FILE_TRANSFER_MAX_BYTES, FILE_TRANSFER_TIMEOUT_MS } from "./file-transfer-contract";
import { withWorkspaceFileReadStream, writeWorkspaceFileStream } from "./workspace-file-streams";
import { workspaceTransferError } from "./workspace-file-transfer-errors";
import { cleanupWorkspaceTransferFiles } from "./workspace-transfer-cleanup";

/** A server-issued conditional object read targeting one new workspace file. */
export interface WorkspaceFileImport {
  path: string;
  downloadUrl: string;
  expectedSize: number;
  expectedEtag: string;
}

/** A server-issued object write from one confined workspace file. */
export interface WorkspaceFileExport {
  path: string;
  uploadUrl: string;
  maxBytes: number;
}

/** Caller cancellation and retry identity; neither carries storage credentials. */
export interface WorkspaceFileTransferOptions {
  signal?: AbortSignal;
  opId?: string;
  /** Called only for a first publish, never for a replayed operation receipt. */
  onCommitted?: () => void;
  /** Startup limits supplied by the execution owner; omitted callers retain the defaults. */
  limits?: WorkspaceFileTransferLimits;
}

/** Independent execution-point ceiling, without any environment-variable dependency in the SDK. */
export interface WorkspaceFileTransferLimits {
  maxBytes: number;
  timeoutMs: number;
}

/** Reject invalid budgets before timers or filesystem resources are acquired. */
function executionLimits(options: WorkspaceFileTransferOptions): WorkspaceFileTransferLimits {
  const limits = options.limits ?? { maxBytes: FILE_TRANSFER_MAX_BYTES, timeoutMs: FILE_TRANSFER_TIMEOUT_MS };
  if (
    !Number.isSafeInteger(limits.maxBytes) ||
    limits.maxBytes <= 0 ||
    !Number.isSafeInteger(limits.timeoutMs) ||
    limits.timeoutMs <= 0 ||
    limits.timeoutMs > 2_147_483_647
  )
    throw workspaceTransferError("EINVAL", "Invalid file transfer execution limits");
  return limits;
}

let active = false;

/** Bound each execution point without queuing multi-hundred-MiB transfers. */
async function transfer<T>(
  options: WorkspaceFileTransferOptions,
  limits: WorkspaceFileTransferLimits,
  execute: (signal: AbortSignal) => Promise<T>,
) {
  options.signal?.throwIfAborted();
  if (active) throw workspaceTransferError("FILE_TRANSFER_BUSY", "Another file transfer is already running");
  active = true;
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new DOMException("File transfer timed out", "TimeoutError")),
    limits.timeoutMs,
  );
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  try {
    return await execute(signal);
  } finally {
    clearTimeout(timeout);
    controller.abort();
    active = false;
  }
}

/** Validate the trusted control-plane URL while keeping parser errors free of signatures. */
function transferUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw workspaceTransferError("EINVAL", "Invalid object storage URL");
  }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash)
    throw workspaceTransferError("EINVAL", "Invalid object storage URL");
  return url.href;
}

/** Never attach signed URLs or upstream error bodies to transferable error objects. */
async function objectRequest(url: string, init: RequestInit & { signal: AbortSignal }): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(transferUrl(url), { ...init, redirect: "error", decompress: false });
  } catch {
    init.signal.throwIfAborted();
    throw workspaceTransferError("TRANSFER_HTTP_ERROR", "Object storage request failed");
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw workspaceTransferError(
      response.status === 412 ? "TRANSFER_SOURCE_CHANGED" : "TRANSFER_HTTP_ERROR",
      `Object storage request failed (${response.status})`,
    );
  }
  return response;
}

/** Stream a conditional object read into a safely staged, exclusive workspace file. */
export async function importWorkspaceFile(
  workspace: string,
  params: WorkspaceFileImport,
  options: WorkspaceFileTransferOptions = {},
): Promise<{ name: string; path: string; size: number; version: string }> {
  const limits = executionLimits(options);
  if (!Number.isSafeInteger(params.expectedSize) || params.expectedSize < 0)
    throw workspaceTransferError("EINVAL", "Invalid transfer size");
  if (params.expectedSize > limits.maxBytes)
    throw workspaceTransferError("EFBIG", "File exceeds the transfer size limit");
  return transfer(options, limits, async (signal) => {
    try {
      await cleanupWorkspaceTransferFiles(workspace, signal);
    } catch (error) {
      signal.throwIfAborted();
      // Reclaim abandoned files only on import; cleanup failure must not block a safe transfer.
      console.warn("[workspace-file-transfer] staging cleanup failed", {
        code: error instanceof Error && "code" in error ? error.code : "unknown",
      });
    }
    signal.throwIfAborted();
    const response = await objectRequest(params.downloadUrl, {
      signal,
      headers: { "If-Match": params.expectedEtag },
    });
    if (!response.body) throw workspaceTransferError("TRANSFER_HTTP_ERROR", "Object storage returned no file body");
    const result = await writeWorkspaceFileStream(workspace, params.path, response.body, {
      expectedSize: params.expectedSize,
      maxBytes: limits.maxBytes,
      signal,
      opId: options.opId,
      onCommitted: options.onCommitted,
    });
    return { name: basename(params.path), path: params.path, ...result };
  });
}

/** Stream an opened regular file to one server-authorized object destination. */
export async function exportWorkspaceFile(
  workspace: string,
  params: WorkspaceFileExport,
  options: WorkspaceFileTransferOptions = {},
): Promise<{ name: string; size: number }> {
  const limits = executionLimits(options);
  if (!Number.isSafeInteger(params.maxBytes) || params.maxBytes < 0)
    throw workspaceTransferError("EINVAL", "Invalid transfer size budget");
  return transfer(options, limits, (signal) =>
    withWorkspaceFileReadStream(
      workspace,
      params.path,
      { maxBytes: Math.min(limits.maxBytes, params.maxBytes), signal },
      async ({ stream, size, name }) => {
        const response = await objectRequest(params.uploadUrl, {
          method: "PUT",
          body: stream,
          signal,
          headers: { "Content-Length": String(size), "Content-Type": "application/octet-stream" },
        });
        await response.body?.cancel();
        return { name, size };
      },
    ),
  );
}
