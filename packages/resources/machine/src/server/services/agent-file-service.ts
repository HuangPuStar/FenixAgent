// AgentFileService —— 统一文件执行面（W5a，P1-7a）
// 文件域的领域执行面：路由决策（machineId 回退链）→ 统一路径校验 → BackEnd 执行
// → 统一错误映射。fs.ts 双分支（W5b）收敛后 `/web` 文件路由只经
// `../facades/machine-file-facade` 进入本层；后续波次小改（W6 校验接 validator /
// W7 事件发布 / W12b 启用 opId/ifMatch）。接口即契约一次到位（read 带 mode、写操作
// 带可选 opId/ifMatch 与 actorId/source 注入参数），避免后续返工。
//
// 认证/授权不在这里：环境归属与角色（`member` → 403，fail-closed）由 Facade 在打开执行面
// 之前判定（§3.2「授权止于 Facade」），本层只接受已授权的显式范围（AgentFileScope）。
//
// 模块拆分（保持单文件 ≤500 行，CLAUDE.md）：类型契约与能力上限常量在
// file-types.ts；执行后端（BackEnd / LocalBackend / RemoteBackend /
// If-Match 版本比对）与路由决策在 file-backends.ts；本文件仅保留执行面。

import { createLogger } from "@fenix/logger";
import { AppError, ValidationError } from "@fenix/platform-sdk";
import { BusyError, DeleteResponseLostError } from "../transport/file-ws-requests";
import { type BackEnd, resolveExecutionBackend } from "./file-backends";
import {
  assertSafePath as assertPathSafe,
  assertRenameTarget,
  normalizeUploadRelativePath,
} from "./file-path-validator";
import { mapTransferError } from "./file-transfer-errors";
import {
  assertTransferPath,
  assertTransferSize,
  type FileExportParams,
  type FileExportResult,
  type FileImportParams,
  type FileImportResult,
  type FileTransferOptions,
} from "./file-transfer-types";
import {
  type AgentFileScope,
  type BatchDeleteResult,
  batchDeleteOutcomeUnknown,
  type FileErrorType,
  type FileReadOptions,
  FileServiceError,
  type FileUploadOptions,
  type FileWriteOptions,
  REMOTE_UPLOAD_LIMIT_MESSAGE,
  type ReadMode,
  type ReadResult,
  type StatResult,
  type TreeResult,
  type UploadFileInput,
  type UploadResult,
  type WriteResult,
} from "./file-types";
import type { FileEntry } from "./workspace-fs";

const logger = createLogger("agent-file-service");

const TREE_CONNECTION_WAIT_MS = 2_000;

// ── 路径校验（W6：实现委托 file-path-validator 纯函数，本地/远程同构）───
/** 统一前置校验（§2.4）：拒绝绝对路径 / `..` 段 / NUL 与控制字符。保持既有
 * 签名（路由层契约）：远程路径在发送 file_op 前同样经过本校验（D5），避免只
 * 依赖机器端自觉。全局 user/ 作用域强制已删除（F1），workspace 根内全部路径
 * 均合法，越界防护由真实路径检查（realpath，workspace-fs）承担。 */
export function assertSafePath(path: string): void {
  assertPathSafe(path);
}

// upload relativePath 规范化/校验（D16 逃逸修复）——实现迁至 validator，接口不变
export { normalizeUploadRelativePath };

/** 删除/写入的空路径（splat 为空串、批量删除 body 中的空项）在协议上与「workspace 根」
 *  不可区分，放行会让一次 DELETE 递归删除整个用户文件区，必须在执行面前统一拒绝。 */
function assertNonEmptyTargetPath(path: string): void {
  if (!path.trim()) throw new ValidationError("路径不能为空");
}

/** 归一化后只剩空段或 `.` 的路径（`"."`、`"./"` 等）指向工作区根本身；删除会递归清空
 *  整个工作区。`..` 段已由 assertSafePath 在前拒绝，这里只需识别域内根等价写法。 */
function isWorkspaceRootTarget(path: string): boolean {
  return path
    .trim()
    .split(/[\\/]+/)
    .every((segment) => segment === "" || segment === ".");
}

function assertDeleteTarget(path: string): void {
  assertNonEmptyTargetPath(path);
  assertSafePath(path);
  if (isWorkspaceRootTarget(path)) throw new ValidationError("不能删除工作区根目录");
}

/** upload 入参整批校验（D16 逃逸修复，W2 语义随迁）：relativePath 与 file.name
 *  （multipart filename 可伪造 `../`，同源漏洞）任一非法即整批拒绝，避免部分
 *  文件已落盘后才发现越界；file.name 无回退目标，空名也拒绝。 */
function validateUploadInputs(dir: string, files: UploadFileInput[], options?: FileUploadOptions): void {
  if (dir) assertSafePath(dir);
  if (files.length === 0) throw new ValidationError("未提供任何文件");
  const targets = new Set<string>();
  if (options?.overwrite !== undefined && typeof options.overwrite !== "boolean")
    throw new ValidationError("overwrite must be boolean");
  for (const file of files) {
    if (file.expectedVersion !== undefined && (!options?.overwrite || !/^[a-f0-9]{64}$/.test(file.expectedVersion)))
      throw new ValidationError("File conditions require explicit overwrite and a content version");
    const target = (normalizeUploadRelativePath(file.relativePath) || file.name)
      .split(/[\\/]+/)
      .filter((part) => part && part !== ".")
      .join("/");
    if (targets.has(target)) throw new ValidationError("Duplicate upload target");
    targets.add(target);
    if (normalizeUploadRelativePath(file.relativePath) === null) {
      throw new ValidationError(
        "Invalid relativePath: must be a relative path without '..' segments or control characters",
      );
    }
    if (normalizeUploadRelativePath(file.name) === null || file.name.trim() === "") {
      throw new ValidationError(
        "Invalid file name: must be a relative path without '..' segments or control characters",
      );
    }
  }
}

// ── 错误映射（backend 细节只进日志，message 面向用户）─────────
/**
 * 把执行期异常收敛成文件域错误信封（§2.4 错误码表）。
 *
 * 导出给 Facade 复用：环境归属失败发生在门面里（授权止于门面，§3.2），但对外必须与执行期失败同一套
 * 分类与文案，否则同一个「环境不可见」会在 403/404 与 503 之间漂移。
 */
export function mapFileError(err: unknown): FileServiceError {
  if (err instanceof FileServiceError) return err;
  if (err instanceof Error && "code" in err && (err.code === "EEXIST" || err.code === "ENOTEMPTY")) {
    return new FileServiceError("目标文件或目录已存在，未覆盖原内容，请修改名称后重试", "path_conflict", 409);
  }
  if (err instanceof Error && "code" in err) {
    if (err.code === "VERSION_CONFLICT")
      return new FileServiceError("文件内容或类型已变化，请刷新后重试", "version_conflict", 409);
    if (err.code === "OPERATION_CONFLICT" || err.code === "EINVAL")
      return new FileServiceError("文件保存条件或操作标识无效", "validation_error", 400);
    if (err.code === "EFBIG") return new FileServiceError(REMOTE_UPLOAD_LIMIT_MESSAGE, "payload_too_large", 413);
  }
  if (err instanceof BusyError) return new FileServiceError("文件服务繁忙，请稍后重试", "busy", 429);
  if (err instanceof AppError) {
    if (err.statusCode === 409 && err.code === "path_conflict") {
      return new FileServiceError("目标文件或目录已存在，未覆盖原内容，请修改名称后重试", "path_conflict", 409);
    }
    const byStatus: Record<number, FileErrorType> = {
      400: "validation_error",
      403: "forbidden",
      404: "not_found",
      409: "version_conflict",
      413: "payload_too_large",
      422: "config_error",
      429: "busy",
      503: "file_service_unavailable",
    };
    const type = byStatus[err.statusCode] ?? "file_service_unavailable";
    return new FileServiceError(err.message, type, err.statusCode);
  }
  logger.error("文件操作失败（未预期异常）", err instanceof Error ? err.message : String(err));
  return new FileServiceError("文件服务不可用，请稍后重试", "file_service_unavailable", 503);
}

// ── 领域执行面（§2.1）────────────────────────────────────────────
/**
 * 文件域执行面：一个已授权环境上的本地/远程文件操作。
 *
 * 实例由 {@link createAgentFileService} 以**显式范围**构造，不接受 actor、不做用户权限判断——环境归属与
 * 角色的授权在 `../facades/machine-file-facade` 完成（§3.2）。因此本接口的每个方法都假定「调用方已确认
 * 该环境属于当前主体」。
 */
export interface AgentFileService {
  /** 初始化时确认当前执行端支持大文件传输。 */
  assertFileTransfer(): Promise<void>;
  /** 把服务端核验后的临时对象安全导入工作区。 */
  importFile(params: FileImportParams, options?: FileTransferOptions): Promise<FileImportResult>;
  /** 将工作区文件流式导出到本次临时对象。 */
  exportFile(params: FileExportParams, options?: FileTransferOptions): Promise<FileExportResult>;
  tree(path?: string): Promise<TreeResult>;
  list(path: string): Promise<FileEntry[]>;
  read(path: string, mode: ReadMode, options?: FileReadOptions): Promise<ReadResult>;
  write(path: string, content: string, options?: FileWriteOptions): Promise<WriteResult>;
  upload(dir: string, files: UploadFileInput[], options?: FileUploadOptions): Promise<UploadResult>;
  delete(path: string, options?: FileWriteOptions): Promise<void>;
  deleteBatch(paths: string[], options?: FileWriteOptions, signal?: AbortSignal): Promise<BatchDeleteResult>;
  mkdir(path: string, options?: FileWriteOptions): Promise<void>;
  rename(oldPath: string, newPath: string, options?: FileWriteOptions): Promise<void>;
  stat(path: string, options?: FileReadOptions): Promise<StatResult>;
  downloadZip(path: string): Promise<NodeJS.ReadableStream>;
}

class AgentFileServiceImpl implements AgentFileService {
  constructor(private scope: AgentFileScope) {}
  async assertFileTransfer(): Promise<void> {
    return this.run((backend) => backend.assertFileTransfer());
  }
  async importFile(params: FileImportParams, options?: FileTransferOptions): Promise<FileImportResult> {
    return this.run(
      (backend) =>
        backend
          .importFile(this.scope.environmentId, params, {
            ...options,
            actorId: this.scope.actorId,
            source: this.scope.source,
          })
          .catch((error) => {
            throw mapTransferError(error);
          }),
      () => {
        assertTransferPath(params.path);
        assertTransferSize(params.expectedSize);
      },
    );
  }
  async exportFile(params: FileExportParams, options?: FileTransferOptions): Promise<FileExportResult> {
    return this.run(
      (backend) =>
        backend
          .exportFile(this.scope.environmentId, params, {
            ...options,
            actorId: this.scope.actorId,
            source: this.scope.source,
          })
          .catch((error) => {
            throw mapTransferError(error);
          }),
      () => assertTransferPath(params.path),
    );
  }
  private async run<T>(
    op: (backend: BackEnd) => Promise<T>,
    validate?: () => void,
    connectionWaitDeadline?: number,
  ): Promise<T> {
    try {
      validate?.();
      const backend = await resolveExecutionBackend(this.scope.environmentId, connectionWaitDeadline);
      return await op(backend);
    } catch (err) {
      throw mapFileError(err);
    }
  }
  private writeOptions<T extends FileWriteOptions>(options?: T): T & FileWriteOptions {
    return { ...options, actorId: this.scope.actorId, source: this.scope.source } as T & FileWriteOptions;
  }
  async tree(path?: string): Promise<TreeResult> {
    const connectionWaitDeadline = performance.now() + TREE_CONNECTION_WAIT_MS;
    const validate = () => (path ? assertSafePath(path) : undefined);
    return this.run(
      (b) => b.tree(this.scope.environmentId, path, connectionWaitDeadline),
      validate,
      connectionWaitDeadline,
    );
  }
  async list(path: string): Promise<FileEntry[]> {
    const validate = () => assertSafePath(path);
    return this.run((b) => b.list(this.scope.environmentId, path), validate);
  }
  async read(path: string, mode: ReadMode, options?: FileReadOptions): Promise<ReadResult> {
    const validate = () => assertSafePath(path);
    return this.run((b) => b.read(this.scope.environmentId, path, mode, options), validate);
  }
  async write(path: string, content: string, options?: FileWriteOptions): Promise<WriteResult> {
    const validate = () => {
      assertNonEmptyTargetPath(path);
      assertSafePath(path);
    };
    return this.run((b) => b.write(this.scope.environmentId, path, content, this.writeOptions(options)), validate);
  }
  async upload(dir: string, files: UploadFileInput[], options?: FileUploadOptions): Promise<UploadResult> {
    const validate = () => validateUploadInputs(dir, files, options);
    return this.run((b) => {
      // 整批校验后再写入，避免超限文件导致部分落盘。
      const oversized = files.find((f) => f.content.byteLength > b.uploadMaxBytes);
      if (oversized) throw new FileServiceError(REMOTE_UPLOAD_LIMIT_MESSAGE, "payload_too_large", 413);
      return b.upload(this.scope.environmentId, dir, files, this.writeOptions(options));
    }, validate);
  }
  async delete(path: string, options?: FileWriteOptions): Promise<void> {
    return this.run(
      (b) => b.delete(this.scope.environmentId, path, this.writeOptions(options)),
      () => assertDeleteTarget(path),
    );
  }

  async deleteBatch(paths: string[], options?: FileWriteOptions, signal?: AbortSignal): Promise<BatchDeleteResult> {
    const valid: Array<{ path: string; index: number }> = [];
    const failures = new Map<number, string>();
    paths.forEach((path, index) => {
      try {
        assertDeleteTarget(path);
        valid.push({ path, index });
      } catch (error) {
        failures.set(index, mapFileError(error).message);
      }
    });
    if (valid.length > 0) {
      await this.run(async (backend) => {
        if (signal?.aborted) throw batchDeleteOutcomeUnknown();
        const environmentId = this.scope.environmentId;
        const writeOptions = this.writeOptions(options);
        const nativeResult = await backend.deleteBatch?.(
          environmentId,
          valid.map(({ path }) => path),
          writeOptions,
          signal,
        );
        if (nativeResult) {
          for (const [position, target] of valid.entries()) {
            const error = nativeResult[position];
            if (error !== undefined) failures.set(target.index, error);
          }
          return;
        }
        for (const { path, index } of valid) {
          if (signal?.aborted) throw batchDeleteOutcomeUnknown();
          try {
            await backend.delete(environmentId, path, writeOptions, signal);
          } catch (error) {
            if (signal?.aborted) throw batchDeleteOutcomeUnknown();
            const failure = mapFileError(error);
            if (error instanceof DeleteResponseLostError) throw batchDeleteOutcomeUnknown();
            failures.set(index, failure.message);
          }
        }
      });
    }

    const result: BatchDeleteResult = { deleted: [], failed: [] };
    paths.forEach((path, index) => {
      const error = failures.get(index);
      if (error !== undefined) result.failed.push({ path, error });
      else result.deleted.push(path);
    });
    return result;
  }

  async mkdir(path: string, options?: FileWriteOptions): Promise<void> {
    const validate = () => assertSafePath(path);
    return this.run((b) => b.mkdir(this.scope.environmentId, path, this.writeOptions(options)), validate);
  }
  async rename(oldPath: string, newPath: string, options?: FileWriteOptions): Promise<void> {
    const validate = () => {
      assertSafePath(oldPath);
      assertSafePath(newPath);
      assertRenameTarget(oldPath, newPath);
    };
    return this.run((b) => b.rename(this.scope.environmentId, oldPath, newPath, this.writeOptions(options)), validate);
  }
  async stat(path: string, options?: FileReadOptions): Promise<StatResult> {
    const validate = () => assertSafePath(path);
    return this.run((b) => b.stat(this.scope.environmentId, path, options), validate);
  }
  async downloadZip(path: string): Promise<NodeJS.ReadableStream> {
    const validate = () => assertSafePath(path);
    return this.run((b) => b.downloadZip(this.scope.environmentId, path), validate);
  }
}

/**
 * 构造某环境的文件执行面。
 *
 * 只接受显式范围（环境 + 写操作审计身份），环境归属与角色授权由 Facade 前置完成——迁移前这里还接收
 * 组织/用户/角色并在每次操作内调用 `getOwnedEnvironment`，那是把应用层授权放在领域执行面里（§3.2）。
 */
export function createAgentFileService(scope: AgentFileScope): AgentFileService {
  return new AgentFileServiceImpl(scope);
}
