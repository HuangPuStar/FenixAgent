/**
 * fs.ts — workspace 文件系统 API 模块
 *
 * 封装基于环境（environment）的 workspace 全目录文件浏览、读写、上传和文件树管理操作。
 * 后端路由前缀为 /web/environments/:id/fs，本模块内部拼接完整路径。
 *
 * 归属本包（§5.1「接口对应哪张表、哪个 owner」+ §9 归属表「文件、机器、Sandbox → Machine」）：
 * 服务端实现就在本包 `src/server/routes/web/fs.ts`，客户端随同一 owner 落 `web/api/`。
 * 2026-09-24 由宿主 `apps/web/src/api/fs.ts` 迁入（台账 `ce-standards-todo.md` D2），宿主
 * 不再持有副本、不保留兼容 shim；`opId` 生成点半随迁入 `../lib/random-uuid`。
 */

import { ApiError, request, WRITE_TIMEOUT_MS } from "@fenix/web-runtime/api/request";
import { PREVIEW_PROOF_FILE, PREVIEW_PROOF_HEADER } from "../../src/preview-proof";
import { randomUUID } from "../lib/random-uuid";
import { encodeWorkspaceUrlPath } from "./file-uploads";

export * from "./file-downloads";
export * from "./file-uploads";

/** 目录列表单条记录 */
interface FileEntry {
  name: string;
  path: string;
  type: "dir" | "file";
  size: number;
  modifiedAt: number;
}

/** 目录列表响应 */
interface FileListResponse {
  entries: FileEntry[];
}

/** 文件内容响应 */
interface FileContent {
  name: string;
  path: string;
  content: string;
  size: number;
  encoding: string;
  version?: string;
}

/** 文件写入响应 */
interface FileWriteResult {
  version?: string;
  name: string;
  path: string;
  size: number;
}

/** 文件树响应（被导出的 TreeRevalidation 引用，故一并公开） */
export interface TreeResponse {
  paths: string[];
  mtimes?: Record<string, number>;
  sizes?: Record<string, number>;
}

/** 重命名响应 */
interface RenameResponse {
  oldPath: string;
  newPath: string;
}

/** 创建目录响应 */
interface MkdirResponse {
  path: string;
}

/** 文件树条件请求结果：304 必须与失败区分开，调用方据此保留上一份可用树。 */
export type TreeRevalidation =
  | { status: "not-modified" }
  | { status: "updated"; etag: string | null; tree: TreeResponse };

/**
 * 条件重取 workspace 文件树（If-None-Match → 304 + ETag 读回）。
 *
 * 该端点以 ETag/304 跳过重复载荷（后端实现见 packages/resources/machine `fs.ts` 的
 * `conditionalResponse`），而 `request()` 既不暴露响应头、也不把 304 当可区分结果
 * （304 非 2xx，会被归一到 `请求失败 (304)`），因此这里按与 `downloadWorkspacePath` 相同的能力缺口
 * 用裸 fetch 实现条件语义，调用方只消费结果；补 `request()` 条件请求能力后再收口（前端规范 §5.3）。
 *
 * @param id - 环境 ID
 * @param etag - 上次响应携带的 ETag；为空表示无条件请求
 * @param signal - 新请求或环境换代时取消过期的回源
 */
export async function revalidateWorkspaceTree(
  id: string,
  etag?: string | null,
  signal?: AbortSignal,
): Promise<TreeRevalidation> {
  const headers: Record<string, string> = {};
  if (etag) headers["If-None-Match"] = etag;

  const response = await fetch(`/web/environments/${encodeURIComponent(id)}/fs/tree`, {
    credentials: "include",
    headers,
    signal,
  });
  if (response.status === 304) return { status: "not-modified" };
  if (!response.ok) {
    throw new ApiError(
      `Tree revalidate failed: ${response.status}`,
      response.status >= 500 ? "SERVER_ERROR" : "UNKNOWN",
    );
  }

  const payload = (await response.json()) as { success?: boolean; data?: TreeResponse };
  if (payload.success === false) throw new ApiError("Tree revalidate rejected", "UNKNOWN");

  return {
    status: "updated",
    etag: response.headers.get("etag"),
    // paths 归一为数组：调用方（文件树）直接展开，缺字段时保持旧的「空树」语义
    tree: { paths: payload.data?.paths ?? [], mtimes: payload.data?.mtimes, sizes: payload.data?.sizes },
  };
}

/** 批量删除响应 */
interface BatchDeleteResponse {
  deleted: string[];
  failed: Array<{ path: string; error: string }>;
}

/**
 * 拼接预览器的源文件 URL（`/web/environments/:id/fs` 文件代理路由 + `preview=true`）。
 *
 * 后端按 `preview=true` 走二进制流预览（`src/server/routes/web/fs.ts`）。
 * **拼装归域模块**（§5.8 禁止在组件中拼装后端 URL）：宿主应用把它经 `PreviewTab` / `FileViewerPreview`
 * 的 `buildPreviewUrl` 注入 `@fenix/ui-components`，包内只消费结果、不再自带一份路由字面量。
 * 逐段编码，避免 `#` 等合法文件名字符被浏览器解释成 URL fragment。
 */
export function buildPreviewSourceUrl(environmentId: string, filePath: string): string {
  return `/web/environments/${encodeURIComponent(environmentId)}/fs/${encodeWorkspaceUrlPath(filePath)}?preview=true`;
}

/**
 * 读取预览源文件，作为取数原语注入给 `@fenix/ui-components` 的预览器（`fetchPreview`）。
 *
 * 支持取正文原始字节，以及 HTML 和媒体等 URL 预览的 HEAD 状态检查。
 *
 * 为什么是裸 `fetch`（§5.3 能力缺口，非本模块取巧）：该路由回的是**文件字节 / HTML 正文**，
 * `request()` 只解 `{ success, data }` JSON 信封，非 JSON 分支会先把 body 消费掉并归一为
 * SERVER_ERROR。**为什么注入而不是让组件自己取数**：`@fenix/ui-components` 是纯展示包，
 * 依赖矩阵不允许它依赖 `@fenix/web-runtime`，若包内保留全局 `fetch` 兜底，组件就会直连后端
 * （§5.8）。返回原始 `Response` 由调用方按 `ok` 判定后消费（与 sandbox `executeCommand` 同类，
 * 同样登记在 §5.3）；成功与失败都不弹提示——用户可见文案归调用方的失败态。
 * 补 `request()` 的 blob 能力后，本函数整体退回 `request()`。
 */
export function readPreviewSource(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, { credentials: "include", ...init });
}

/** Reject generic proxy or SPA responses when issuing a workspace preview capability. */
export function isAuthorizedFilePreview(response: Response): boolean {
  return response.status === 200 && response.headers.get(PREVIEW_PROOF_HEADER) === PREVIEW_PROOF_FILE;
}

export const fsApi = {
  /**
   * 递归获取 workspace 完整文件树（黑名单过滤）。
   * @param id - 环境 ID
   */
  tree: (id: string) => request<TreeResponse>("/web/environments/:id/fs/tree", { params: { id } }),

  /**
   * 获取 workspace 指定路径的目录列表。
   * @param id - 环境 ID
   * @param subpath - 可选的子目录路径（默认为 workspace 根）
   */
  listDir: (id: string, subpath?: string) =>
    request<FileListResponse>("/web/environments/:id/fs", {
      params: { id },
      query: subpath ? { path: subpath } : undefined,
    }),

  /**
   * 读取 workspace 指定路径的文件内容。
   * @param id - 环境 ID
   * @param subpath - 文件路径（相对于 workspace 根）
   */
  readFile: (id: string, subpath: string, options?: { includeVersion?: boolean; signal?: AbortSignal }) =>
    request<FileContent | undefined>(`/web/environments/:id/fs/${encodeWorkspaceUrlPath(subpath)}`, {
      params: { id },
      query: options?.includeVersion ? { includeVersion: true, mode: "text" } : undefined,
      signal: options?.signal,
    }),

  /**
   * 写入文本内容到 workspace 的指定文件。
   * 写操作超时与后端 file_op 对齐（120s），并携带自动生成的 opId 供断网重试幂等去重。
   * @param id - 环境 ID
   * @param subpath - 文件路径（相对于 workspace 根）
   * @param content - 要写入的文本内容
   */
  writeFile: (
    id: string,
    subpath: string,
    content: string,
    signal?: AbortSignal,
    options?: { expectedVersion?: string; opId?: string },
  ) =>
    request<FileWriteResult>(`/web/environments/:id/fs/${encodeWorkspaceUrlPath(subpath)}`, {
      method: "PUT",
      params: { id },
      body: {
        content,
        ...(options?.expectedVersion !== undefined ? { expectedVersion: options.expectedVersion } : {}),
      },
      signal,
      timeout: WRITE_TIMEOUT_MS,
      opId: options?.opId ?? randomUUID(),
    }),

  /** 原子创建空文件；同名路径返回冲突，保留原内容。 */
  createFile: (id: string, subpath: string, signal?: AbortSignal) =>
    request<FileWriteResult>(`/web/environments/:id/fs/${encodeWorkspaceUrlPath(subpath)}`, {
      method: "PUT",
      params: { id },
      body: { content: "", createOnly: true },
      signal,
      timeout: WRITE_TIMEOUT_MS,
      opId: randomUUID(),
    }),

  /**
   * 重命名或移动 workspace 中的文件或目录。
   * 写操作超时与后端对齐（120s），并携带自动生成的 opId 供断网重试幂等去重。
   * @param id - 环境 ID
   * @param oldPath - 原路径
   * @param newPath - 新路径（完整路径，非仅文件名）
   */
  rename: (id: string, oldPath: string, newPath: string, signal?: AbortSignal) =>
    request<RenameResponse>("/web/environments/:id/fs/rename", {
      method: "POST",
      params: { id },
      body: { oldPath, newPath },
      signal,
      timeout: WRITE_TIMEOUT_MS,
      opId: randomUUID(),
    }),

  /**
   * 在 workspace 中创建新目录。
   * 写操作超时与后端对齐（120s），并携带自动生成的 opId 供断网重试幂等去重。
   * @param id - 环境 ID
   * @param path - 要创建的目录路径（相对于 workspace 根）
   */
  mkdir: (id: string, path: string, signal?: AbortSignal) =>
    request<MkdirResponse>("/web/environments/:id/fs/mkdir", {
      method: "POST",
      params: { id },
      body: { path },
      signal,
      timeout: WRITE_TIMEOUT_MS,
      opId: randomUUID(),
    }),

  /**
   * 批量删除 workspace 中的文件。
   * 写操作超时与后端对齐（120s），并携带自动生成的 opId 供断网重试幂等去重。
   * @param id - 环境 ID
   * @param paths - 待删除的文件路径数组
   */
  batchDelete: (id: string, paths: string[], signal?: AbortSignal) =>
    request<BatchDeleteResponse>("/web/environments/:id/fs/batch", {
      method: "DELETE",
      params: { id },
      body: { paths },
      signal,
      timeout: WRITE_TIMEOUT_MS,
      opId: randomUUID(),
    }),
};
