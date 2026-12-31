// file-types.ts — AgentFileService 的类型契约与能力上限（W5a，P1-7a 拆分）
//
// 自 agent-file-service.ts 拆出的契约层（保持门面单文件 ≤500 行，CLAUDE.md，
// 与 transport 侧拆出 file-machine-events / file-op-retry / file-ws-requests 的
// 先例一致）。职责边界：
// - 能力上限常量（§2.4 能力上限不对称条款）：本地 / 远程均为 92MB，
//   W8b 起在 upload 入口强制检查；
// - 门面契约类型：AgentFileScope / FileWriteOptions / ReadResult / StatResult /
//   TreeResult / WriteResult / UploadFileInput / UploadResult / FileErrorType；
// - FileServiceError：门面统一抛出的错误，路由层（W5b）按 type 映射 HTTP 响应。
//
// 本模块为纯类型/常量层（不 import 任何运行时模块），供门面（agent-file-service）、
// 执行后端（file-backends.ts）与路由层共同引用，避免互相导入成环。

// ── 能力上限常量（§2.4 能力上限不对称条款，W8b 起在 upload 入口强制检查）──
// 改本地上限时必须同步宿主传输层的请求体兜底 `apps/server/src/plugins/body-limit.ts`（它必须**大于**本
// 上限，差值留给 multipart 框架开销，取等号就是 AOS-BUG-005：恰好 92MB 的文件进不了门面）；
// `apps/server/src/__tests__/request-body-limit.test.ts` 钉住这条关系。
/** 本地上传固定安全上限；前端产品上限可在此范围内独立调整。 */
export const LOCAL_UPLOAD_MAX_BYTES = 92 * 1024 * 1024;
/** 远程上传固定安全上限，为 Base64 膨胀及协议元信息预留空间。 */
export const REMOTE_UPLOAD_MAX_BYTES = 92 * 1024 * 1024;
/** 上传超限时返回的用户可读提示，本地和远程共用。 */
export const REMOTE_UPLOAD_LIMIT_MESSAGE = "单文件上限 92MB";

// ── 类型定义（契约）──────────────────────────────────────────────
/**
 * 文件域执行面的显式范围。
 *
 * 由 Facade 在完成归属与角色授权后构造（见 `../facades/machine-file-facade`）：执行面本身不做用户权限
 * 判断，也不再持有组织/用户/角色——那三者的唯一用途是归属校验，已随授权上移到门面（§3.2）。
 * `actorId` / `source` 是写操作审计字段，由门面按调用方语义决定（`/web` 面是当前用户 + `user`）。
 */
export interface AgentFileScope {
  readonly environmentId: string;
  /** 写操作审计身份：userId 或 instanceId（供未来非用户来源的调用方使用）。 */
  readonly actorId: string;
  readonly source: "user" | "agent" | "api";
}
/** 写操作可选参数（契约占位，P2 落地）：opId 幂等键 / ifMatch 条件写 / 审计字段 */
export interface FileWriteOptions {
  /** SHA-256 content condition checked at the file execution point. */
  expectedVersion?: string;
  /** 仅创建：执行点原子排他打开，同名路径不得覆盖。 */
  createOnly?: boolean;
  opId?: string;
  ifMatch?: string;
  actorId?: string;
  source?: "user" | "agent" | "api";
}
/** Per-target results for the best-effort batch delete API. */
export interface BatchDeleteResult {
  deleted: string[];
  failed: Array<{ path: string; error: string }>;
}
/** Upload replacement requires an explicit opt-in; default uploads remain exclusive. */
export interface FileUploadOptions extends FileWriteOptions {
  /** Abort the underlying write before atomic replacement. */
  signal?: AbortSignal;
  overwrite?: boolean;
}
/** Content versions are opt-in to avoid hashing ordinary previews and directory trees. */
export interface FileReadOptions {
  includeVersion?: boolean;
  /** 请求与正文核对一致的修改时间，供 HTTP 条件缓存使用。 */
  includeMtime?: boolean;
  /** 预览旧路径失效时由远程节点确认缺失，并返回 404。 */
  confirmMissingPath?: boolean;
}
export type ReadMode = "text" | "binary" | "auto";
/** mtimeMs 仅携带与正文核对一致的修改时间；缺失且无内容版本时，HTTP 读取禁止缓存。 */
export type ReadResult =
  | {
      type: "text";
      name: string;
      path: string;
      content: string;
      size: number;
      encoding: string;
      mtimeMs?: number;
      version?: string;
    }
  | {
      type: "binary";
      name: string;
      path: string;
      size: number;
      mimeType: string;
      stream: NodeJS.ReadableStream;
      mtimeMs?: number;
      version?: string;
    };
export interface TreeResult {
  paths: string[];
  mtimes?: Record<string, number>;
  /** 文件字节大小；缺失表示机器端未提供或 stat 失败，0 表示空文件。 */
  sizes?: Record<string, number>;
  errors?: { path: string; message: string }[];
}
export interface StatResult {
  version?: string;
  size: number;
  isDirectory: boolean;
  modifiedAt: number;
  /** 是否文本文件（本地探测；供预览决策），远程暂无该信息 */
  isText?: boolean;
}
export interface WriteResult {
  /** The content version actually committed, included for conditional editor saves. */
  version?: string;
  name: string;
  path: string;
  size: number;
}
export interface UploadFileInput {
  expectedVersion?: string;
  name: string;
  content: Uint8Array;
  relativePath?: string;
}
export interface UploadResult {
  files: Array<{ name: string; path: string; size: number; version?: string }>;
}
/** The first upload failure retains the exact completed and unattempted targets. */
export interface UploadFailureDetails {
  completedFiles: UploadResult["files"];
  failedFile: string;
  remainingFiles: string[];
}
/** 统一错误码（§2.4）；version_conflict 为 W12b 预留 */
export type FileErrorType =
  | "validation_error"
  | "forbidden"
  | "not_found"
  | "payload_too_large"
  | "config_error"
  | "busy"
  | "file_service_unavailable"
  | "delete_outcome_unknown"
  | "path_conflict"
  | "version_conflict";

/** 门面统一抛出的错误：路由层（W5b）按 type 映射 HTTP 响应，message 面向用户 */
export class FileServiceError extends Error {
  constructor(
    message: string,
    public readonly type: FileErrorType,
    public readonly statusCode: number,
    /** 409 version_conflict 时携带的当前版本（§4.4 覆盖可感知性，响应回显给消费者）；
     *  其他错误类型为 undefined */
    public readonly currentVersion?: { etag: string; mtimeMs: number; size: number },
    public readonly details?: UploadFailureDetails,
  ) {
    super(message);
    this.name = "FileServiceError";
  }
}

/** The machine may already have committed some targets; callers must refresh before a new delete. */
export function batchDeleteOutcomeUnknown(): FileServiceError {
  return new FileServiceError("删除结果未确认，请刷新文件列表后重新选择并确认", "delete_outcome_unknown", 503);
}
