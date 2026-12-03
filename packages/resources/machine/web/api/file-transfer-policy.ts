import { ApiError, request, unwrap } from "@fenix/web-runtime/api/request";

/** 当前环境授权后的文件传输策略；每次操作读取，避免配置变更后沿用旧预算。 */
export interface FileTransferPolicy {
  maxFileBytes: number;
  uploadTimeoutMs: number;
}

/** 读取环境文件传输策略，不依赖 S3 是否启用。 */
export async function readFileTransferPolicy(environmentId: string, signal?: AbortSignal): Promise<FileTransferPolicy> {
  const response = await request<FileTransferPolicy>("/web/environments/:id/file-transfer-policy", {
    params: { id: environmentId },
    signal,
    cache: "no-store",
  });
  signal?.throwIfAborted();
  const policy = await unwrap(Promise.resolve(response));
  if (
    !Number.isSafeInteger(policy.maxFileBytes) ||
    policy.maxFileBytes <= 0 ||
    !Number.isSafeInteger(policy.uploadTimeoutMs) ||
    policy.uploadTimeoutMs <= 0
  ) {
    throw new ApiError("", "INVALID_RESPONSE");
  }
  return policy;
}

/** 控制接口为业务执行预算保留一分钟回执余量。 */
export function fileTransferControlTimeout(policy: FileTransferPolicy): number {
  return policy.uploadTimeoutMs + 60_000;
}
