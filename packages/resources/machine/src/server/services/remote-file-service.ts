import { AppError } from "@fenix/platform-sdk";
import { machine } from "@fenix/resource-machine/db";
import { eq } from "drizzle-orm";
import { getMachineAgentConfigPort, type MachineAgentConfigNode } from "../agent-config-port";
import { getMachineConfig } from "../config";
import { getMachineDatabase } from "../db";
import { getEnvironmentById } from "../environment-port";
import { getMachineSandboxRoutePort, type SandboxRouteResult } from "../sandbox-route-port";
import { waitForFileWsConnection } from "../transport/file-op-retry";
import { type FileOpOptions, type FileOpResult, isFileWsConnected, sendFileOpAndWait } from "../transport/file-ws-port";
import {
  type FileReadOptions,
  FileServiceError,
  type FileUploadOptions,
  type FileWriteOptions,
  REMOTE_UPLOAD_LIMIT_MESSAGE,
  REMOTE_UPLOAD_MAX_BYTES,
} from "./file-types";
import { assertContentCapability, throwContentResponseError, verifySnapshot } from "./remote-file-content";

type RemoteMachineResolutionInput = {
  /**
   * 环境绑定的 Agent 配置声明的执行节点；无绑定或无配置时为 null。
   *
   * 取数经 `MachineAgentConfigPort`（宿主装配注入），本包不导入 agent-config 的入口，也不自己解析
   * `agentNode` / `machineId` 的优先级——那份规则只在 owner 侧存在一份。
   */
  agentNode: MachineAgentConfigNode | null;
  sandboxMachineId: string | null;
  sandboxSelected: boolean;
  defaultMachineId: string | null;
};

/** 根据运行节点配置选择文件操作使用的 Machine 身份。 */
export function selectRemoteMachineId(input: RemoteMachineResolutionInput): string | null {
  if (input.agentNode?.kind === "machine") {
    return input.agentNode.machineId;
  }
  if (input.sandboxSelected) return input.sandboxMachineId;
  return input.defaultMachineId;
}

// ── 远程 zip 单帧上限与 413 文案（W16，§7.9）──
// 92MB ZIP 编码后约 122.67MB，必须小于服务端配置的 WS 消息上限。
const REMOTE_ZIP_MAX_BYTES = 92 * 1024 * 1024;
/** zip 超限的 413 用户可读文案（跨 plan 契约："建议选择子目录"），fs-zip-remote.test.ts 断言锁定 */
export const REMOTE_ZIP_LIMIT_MESSAGE = "目录打包后超过 92MB（远程环境），建议选择子目录后重试";

// zip 超时派生（§7.9：默认 60s 不够，按 60s + 总包/2MB/s 预算）。单帧过渡版发送时
// 总包未知，按 92MB 上限派生（60s + 46s = 106s）；分块二期首帧携带总大小后改按实际总包派生。
const REMOTE_ZIP_TIMEOUT_MS = 60_000 + (REMOTE_ZIP_MAX_BYTES / (2 * 1024 * 1024)) * 1000;

/**
 * 判断 environment 是否绑定了远程 machine（且 file-ws 已连接）。
 * 优先级：显式 Machine > Sandbox Instance Machine > 默认 Machine > null（本地）
 *
 * 三分语义（§2.4 machineId 配置校验，区分"配置错误"与"连接不可用"）：
 * - 无 machineId 配置 → 返回 null（调用方使用本地 FS）
 * - machineId 已配置但不存在于 DB machine 表 → 422 config_error（配置错误，
 *   message 提示去管理面检查；RCS_DEFAULT_MACHINE_ID 兜底机器由宿主的启动引导经本包的
 *   `ensureDefaultMachine` 自动补齐，存在性校验会通过）
 * - machineId 存在但 file-ws 未连接 → 等待可选的取树截止值后返回 503 file_service_unavailable（明确拒绝
 *   本地回退，避免"配置了远程机器，用户以为文件在远程，实际落在本地"的分裂场景）
 * - 连接正常 → 返回 machineId
 */
export async function getRemoteMachineId(envId: string, connectionWaitDeadline?: number): Promise<string | null> {
  const env = await getEnvironmentById(envId);
  if (!env) return null;
  // 执行节点按配置 ID 读、不按环境组织收窄：显式机器/显式池是 Agent 的依赖，跨组织共享时文件请求必须
  // 与启动路径落在同一个节点，否则实例在共享方的机器上跑、文件却写到调用方默认机器或本地。
  const agentNode = env.agentConfigId
    ? await getMachineAgentConfigPort().getExecutionNode({ agentConfigId: env.agentConfigId })
    : null;

  // 沙盒分支归 sandbox 判定：池选择与活跃实例查询读的是它自己的模块配置和池、实例表，本包不反向查询，
  // 只取它装配时注入的端口结果。端口为空表示该 assembly profile 未装配沙盒模块——降级为「无沙盒能力」，
  // 不是错误（与绑定式 host port 的 fail-fast 语义不同）。
  const sandboxPort = getMachineSandboxRoutePort();
  const sandboxRoute: SandboxRouteResult = sandboxPort
    ? await sandboxPort.resolveSandboxRoute({
        explicitSandboxPoolId: agentNode?.kind === "sandbox" ? agentNode.sandboxPoolId : null,
        explicitSandboxPoolOrganizationId: agentNode?.kind === "sandbox" ? agentNode.organizationId : null,
        boundToMachine: agentNode?.kind === "machine",
        organizationId: env.organizationId ?? env.userId ?? "",
        userId: env.userId ?? "",
      })
    : { sandboxSelected: false, machineId: null };

  const machineId = selectRemoteMachineId({
    agentNode,
    sandboxMachineId: sandboxRoute.machineId,
    sandboxSelected: sandboxRoute.sandboxSelected,
    defaultMachineId: getMachineConfig().defaultMachineId ?? null,
  });

  // 没有配置 machine → 本地 FS
  if (!machineId) return null;

  // 存在性校验：machineId 不在 DB machine 表中 → 422（配置错误），
  // 与"存在但未连接"的 503 区分，避免三种根因都归 503 误导排障
  const rows = await getMachineDatabase().select().from(machine).where(eq(machine.id, machineId)).limit(1);
  if (rows.length === 0) {
    throw new AppError(`远程机器配置不存在 (machine: ${machineId})，请到管理面检查机器配置`, "config_error", 422);
  }

  // 取树允许短暂换链；预算耗尽后仍拒绝本地回退，避免远程文件落到本地。
  if (!(await waitForFileWsConnection(() => isFileWsConnected(machineId), connectionWaitDeadline))) {
    throw new AppError(
      `远程机器文件服务不可用 (machine: ${machineId})，请检查远程机器是否在线`,
      "file_service_unavailable",
      503,
    );
  }

  return machineId;
}

/**
 * 检查远程 machine 的 file-ws 是否可用。
 * 如果不可用，抛出带有明确提示的 Error。
 */
function assertFileWsAvailable(machineId: string): void {
  if (!isFileWsConnected(machineId)) {
    throw new Error(`远程机器文件服务不可用 (machine: ${machineId})，请检查远程机器是否在线`);
  }
}

export interface RemoteFileEntry {
  name: string;
  path: string;
  type: "dir" | "file";
  size: number;
  modifiedAt: number;
}

/** 列出远程目录内容 */
export async function remoteListDir(machineId: string, envId: string, queryPath: string): Promise<RemoteFileEntry[]> {
  assertFileWsAvailable(machineId);
  const result = await sendFileOpAndWait(machineId, "list", { path: queryPath, environmentId: envId });
  if (result.status === "error") throw new Error(result.error as string);
  return (result.data as { entries: RemoteFileEntry[] }).entries;
}

/** 旧节点仅串行化原生异常；只识别回执开头的 ENOENT，避免路径文本干扰判断。 */
function isLegacyMissingPath(result: FileOpResult): boolean {
  return (
    result.errorCode === undefined &&
    result.statusCode === undefined &&
    /^ENOENT: no such file or directory(?:,|$)/.test(result.error ?? "")
  );
}

/** 正常预览刷新直接读正文；旧节点明确报告读路径缺失时，才追加一次 stat。 */
async function throwReadResponseError(
  machineId: string,
  envId: string,
  path: string,
  result: FileOpResult,
  options?: FileReadOptions,
): Promise<never> {
  if (options?.includeVersion || (options?.confirmMissingPath && result.errorCode === "not_found"))
    throwContentResponseError(result);
  if (options?.confirmMissingPath && isLegacyMissingPath(result)) await remoteStat(machineId, envId, path, options);
  throw new Error(result.error ?? "Remote file read failed");
}

/** 获取远程文件 stat 信息 */
export async function remoteStat(
  machineId: string,
  envId: string,
  filePath: string,
  options?: FileReadOptions,
): Promise<{ size: number; isDirectory: boolean; modifiedAt: number; version?: string }> {
  assertFileWsAvailable(machineId);
  if (options?.includeVersion) assertContentCapability(machineId);
  const result = await sendFileOpAndWait(machineId, "stat", {
    path: filePath,
    environmentId: envId,
    ...(options?.includeVersion ? { includeVersion: true } : {}),
  });
  if (result.status === "error") {
    if (options?.includeVersion || (options?.confirmMissingPath && result.errorCode === "not_found"))
      throwContentResponseError(result);
    if (options?.confirmMissingPath && isLegacyMissingPath(result))
      throw new FileServiceError("文件不存在", "not_found", 404);
    throw new Error(result.error as string);
  }
  const info = result.data as { size: number; isDirectory: boolean; modifiedAt: number; version?: string };
  if (
    options?.includeVersion &&
    !info.isDirectory &&
    (typeof info.version !== "string" || !/^[a-f0-9]{64}$/.test(info.version))
  )
    throw new AppError("远程文件版本无效", "remote_response_invalid", 503);
  return info;
}

/** 读取远程文本文件 */
export async function remoteReadFile(
  machineId: string,
  envId: string,
  filePath: string,
  options?: FileReadOptions,
): Promise<{ name: string; path: string; content: string; size: number; encoding: string; version?: string }> {
  assertFileWsAvailable(machineId);
  if (options?.includeVersion) assertContentCapability(machineId);
  const result = await sendFileOpAndWait(machineId, "read", {
    path: filePath,
    environmentId: envId,
    ...(options?.includeVersion ? { includeVersion: true } : {}),
  });
  if (result.status === "error") return throwReadResponseError(machineId, envId, filePath, result, options);
  const snapshot = result.data as { content?: string; data?: string; version?: string };
  if (options?.includeVersion) verifySnapshot(Buffer.from(snapshot.content ?? ""), snapshot.version);
  return result.data as {
    name: string;
    path: string;
    content: string;
    size: number;
    encoding: string;
    version?: string;
  };
}

/** 读取远程二进制文件（base64） */
export async function remoteReadBinaryFile(
  machineId: string,
  envId: string,
  filePath: string,
  options?: FileReadOptions,
): Promise<{ name: string; path: string; data: string; size: number; mimeType: string; version?: string }> {
  assertFileWsAvailable(machineId);
  if (options?.includeVersion) assertContentCapability(machineId);
  const result = await sendFileOpAndWait(machineId, "read_binary", {
    path: filePath,
    environmentId: envId,
    ...(options?.includeVersion ? { includeVersion: true } : {}),
  });
  if (result.status === "error") {
    if (!options?.includeVersion && result.errorCode === "payload_too_large" && result.statusCode === 413) {
      throw new AppError("单文件下载上限 92MB", "payload_too_large", 413);
    }
    return throwReadResponseError(machineId, envId, filePath, result, options);
  }
  const snapshot = result.data as { content?: string; data?: string; version?: string };
  if (options?.includeVersion) verifySnapshot(Buffer.from(snapshot.data ?? "", "base64"), snapshot.version);
  return result.data as { name: string; path: string; data: string; size: number; mimeType: string; version?: string };
}

/** 写入远程文本文件；仅创建复用既有排他上传协议，opId 与审计字段继续透传。 */
export async function remoteWriteFile(
  machineId: string,
  envId: string,
  filePath: string,
  content: string,
  options?: FileOpOptions & Pick<FileWriteOptions, "expectedVersion">,
  createOnly = false,
): Promise<{ name: string; path: string; size: number; version?: string }> {
  if (createOnly) {
    const name = filePath.slice(filePath.lastIndexOf("/") + 1);
    const result = await remoteUploadFiles(
      machineId,
      envId,
      "",
      [
        {
          name,
          relativePath: filePath,
          content: Buffer.from(content).toString("base64"),
        },
      ],
      options,
    );
    return result.files[0];
  }
  assertFileWsAvailable(machineId);
  if (options?.expectedVersion !== undefined) assertContentCapability(machineId, true);
  const result = await sendFileOpAndWait(
    machineId,
    "write",
    {
      path: filePath,
      content,
      ...(options?.expectedVersion !== undefined ? { expectedVersion: options.expectedVersion } : {}),
      environmentId: envId,
    },
    120_000,
    options,
  );
  if (result.status === "error") {
    if (options?.expectedVersion !== undefined) throwContentResponseError(result);
    if (result.errorCode === "version_conflict")
      throw new FileServiceError("文件内容或类型已变化，请刷新后重试", "version_conflict", 409);
    throw new Error(result.error as string);
  }
  const saved = result.data as { name: string; path: string; size: number; version?: string };
  if (options?.expectedVersion !== undefined) verifySnapshot(Buffer.from(content), saved.version);
  return saved;
}

/**
 * 上传文件到远程机器（base64 编码）。
 * 单文件限制与门面同源；发送前根据 base64 padding 还原字节数，避免超限文件进入传输。
 */
export async function remoteUploadFiles(
  machineId: string,
  envId: string,
  dir: string,
  files: Array<{ name: string; content: string; relativePath: string; expectedVersion?: string }>,
  options?: FileOpOptions & Pick<FileUploadOptions, "overwrite">,
): Promise<{ files: Array<{ name: string; path: string; size: number; version?: string }> }> {
  assertFileWsAvailable(machineId);
  if (options?.overwrite || files.some((file) => file.expectedVersion !== undefined))
    assertContentCapability(machineId, true);
  let totalBytes = 0;
  for (const file of files) {
    const padding = file.content.endsWith("==") ? 2 : file.content.endsWith("=") ? 1 : 0;
    const originalBytes = Math.floor((file.content.length * 3) / 4) - padding;
    if (originalBytes > REMOTE_UPLOAD_MAX_BYTES) {
      throw new AppError(REMOTE_UPLOAD_LIMIT_MESSAGE, "payload_too_large", 413);
    }
    totalBytes += originalBytes;
  }
  // 单文件合规的多文件批次也会膨胀为同一条 Base64 消息。
  if (totalBytes > REMOTE_UPLOAD_MAX_BYTES) {
    throw new AppError("单次上传文件总量上限 92MB，请分批上传", "payload_too_large", 413);
  }
  const result = await sendFileOpAndWait(
    machineId,
    "upload",
    {
      dir,
      files,
      ...(options?.overwrite !== undefined ? { overwrite: options.overwrite } : {}),
      environmentId: envId,
    },
    120_000,
    options,
  );
  if (result.status === "error") {
    if (options?.overwrite) throwContentResponseError(result);
    if (result.errorCode === "path_conflict" && result.statusCode === 409) {
      throw new AppError("目标文件或目录已存在，未覆盖原内容，请修改名称后重试", "path_conflict", 409);
    }
    throw new Error(result.error as string);
  }

  const data = result.data as
    | { files?: Array<{ name?: unknown; path?: unknown; size?: unknown; version?: string }> }
    | undefined;
  if (!data || !Array.isArray(data.files) || data.files.length !== files.length) {
    throw new AppError("远程文件服务返回了无效的上传结果，请升级远程运行时后重试", "remote_response_invalid", 503);
  }
  const expectedPrefix = dir ? `${dir.replace(/\/+$/, "")}/` : "";
  for (let index = 0; index < files.length; index++) {
    const actual = data.files[index];
    if (options?.overwrite && actual) verifySnapshot(Buffer.from(files[index].content, "base64"), actual.version);
    const expectedPath = `${expectedPrefix}${files[index].relativePath}`;
    if (
      !actual ||
      typeof actual.name !== "string" ||
      typeof actual.path !== "string" ||
      typeof actual.size !== "number" ||
      actual.path !== expectedPath
    ) {
      throw new AppError("远程文件服务返回了错误的上传路径，请升级远程运行时后重试", "remote_response_invalid", 503);
    }
  }
  return { files: data.files as Array<{ name: string; path: string; size: number; version?: string }> };
}

/** 删除远程文件（options.opId 幂等键透传，§7.2） */
export async function remoteDeleteFile(
  machineId: string,
  envId: string,
  filePath: string,
  options?: FileOpOptions,
): Promise<{ ok: boolean }> {
  assertFileWsAvailable(machineId);
  const result = await sendFileOpAndWait(
    machineId,
    "delete",
    { path: filePath, environmentId: envId },
    undefined,
    options,
  );
  if (result.status === "error") throw new Error(result.error as string);
  return result.data as { ok: boolean };
}

/** 重命名远程文件/目录（options.opId 幂等键透传，§7.2） */
export async function remoteRename(
  machineId: string,
  envId: string,
  oldPath: string,
  newPath: string,
  options?: FileOpOptions,
): Promise<{ oldPath: string; newPath: string }> {
  assertFileWsAvailable(machineId);
  const result = await sendFileOpAndWait(
    machineId,
    "rename",
    {
      oldPath,
      newPath,
      environmentId: envId,
    },
    undefined,
    options,
  );
  if (result.status === "error") {
    if (result.errorCode === "path_conflict" && result.statusCode === 409) {
      throw new AppError("目标文件或目录已存在，未覆盖原内容，请修改名称后重试", "path_conflict", 409);
    }
    throw new Error(result.error as string);
  }
  return result.data as { oldPath: string; newPath: string };
}

/** 创建远程目录（options.opId 幂等键透传，§7.2） */
export async function remoteMkdir(
  machineId: string,
  envId: string,
  dirPath: string,
  options?: FileOpOptions,
): Promise<{ path: string }> {
  assertFileWsAvailable(machineId);
  const result = await sendFileOpAndWait(
    machineId,
    "mkdir",
    { path: dirPath, environmentId: envId },
    undefined,
    options,
  );
  if (result.status === "error") throw new Error(result.error as string);
  return result.data as { path: string };
}

/** 递归列出远程 workspace 下所有路径；连接等待与发送重试共用可选的单调时钟截止值。 */
export async function remoteTree(
  machineId: string,
  envId: string,
  connectionWaitDeadline?: number,
): Promise<{
  paths: string[];
  mtimes?: Record<string, number>;
  sizes?: Record<string, number>;
  errors?: { path: string; message: string }[];
}> {
  await waitForFileWsConnection(() => isFileWsConnected(machineId), connectionWaitDeadline);
  assertFileWsAvailable(machineId);
  const result = await sendFileOpAndWait(machineId, "tree", { environmentId: envId }, undefined, {
    connectionWaitDeadline,
  });
  if (result.status === "error") throw new Error(result.error as string);
  return result.data as {
    paths: string[];
    mtimes?: Record<string, number>;
    sizes?: Record<string, number>;
    errors?: { path: string; message: string }[];
  };
}

/**
 * 远程目录打包 zip（file_op "zip"，W16，§7.9）。
 * 单帧回传：机器端打包完成后一次性以 base64 返回（受 W8a 128MB WS 载荷约束 →
 * zip ≤ ~92MB）；超过 92MB 抛 413 payload_too_large + "建议选择子目录"，不截断。
 * 机器端 zip 操作未上线（外部依赖）时返回 status:"error"，由调用方映射 503 明确错误。
 * @returns base64 编码的 zip 单帧
 */
export async function remoteZip(machineId: string, envId: string, path: string): Promise<string> {
  assertFileWsAvailable(machineId);
  const result = await sendFileOpAndWait(machineId, "zip", { path, environmentId: envId }, REMOTE_ZIP_TIMEOUT_MS);
  if (result.status === "error") {
    if (result.errorCode === "payload_too_large" && result.statusCode === 413) {
      throw new AppError(REMOTE_ZIP_LIMIT_MESSAGE, "payload_too_large", 413);
    }
    if (result.errorCode === "busy" && result.statusCode === 429) {
      throw new AppError("远程 ZIP 服务繁忙，请稍后重试", "busy", 429);
    }
    throw new Error(result.error as string);
  }
  const data = result.data as string;
  // 从 base64 精确反推原始字节数（含 padding，与 remoteUploadFiles 同法）：
  // >92MB 明确拒绝，不得截断回传部分 zip（不完整包对消费者比失败更糟）
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  const originalBytes = Math.floor((data.length * 3) / 4) - padding;
  if (originalBytes > REMOTE_ZIP_MAX_BYTES) {
    throw new AppError(REMOTE_ZIP_LIMIT_MESSAGE, "payload_too_large", 413);
  }
  return data;
}
