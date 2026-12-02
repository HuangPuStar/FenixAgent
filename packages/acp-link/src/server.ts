import { type ChildProcess, spawn } from "node:child_process";
import os from "node:os";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { createCcbHandler } from "@fenix/ccb";
import { createClaudeCodeHandler } from "@fenix/claude-code";
import { createOpencodeHandler } from "@fenix/opencode";
import { createPeriHandler } from "@fenix/peri";
import type { AgentLaunchSpec } from "@fenix/plugin-sdk";
import { forwardUserInputQueueRequest } from "./acp-dispatcher.js";
import { cancelAllFileOps, cancelFileOp, handleFileOp } from "./client/file-operations.js";
import {
  type AcceptedInstance,
  type AgentType,
  type EngineHandler,
  InstanceManager,
  type RejectedInstance,
} from "./client/instance-manager.js";
import { SessionManager } from "./client/session-manager.js";
import { initRegistry } from "./client/workspace-registry.js";
import { extractModelState, extractModeState } from "./config-options-utils.js";
import { createElicitationHandler, type ElicitationHandler } from "./elicitation.js";
import {
  ACP_METHOD,
  createErrorResponse,
  createForwardedErrorResponse,
  createNotification,
  createSuccessResponse,
  isJsonRpcMessage,
  isJsonRpcRequest,
  isTransportMessage,
  type JsonRpcRequest,
} from "./json-rpc.js";
import { readPlatformMcpServers } from "./mcp-servers.js";
import { buildPeriCapabilityMeta, isPeriTaskNotificationMethod } from "./peri-task-capability.js";
import { createReconnectScheduler } from "./reconnect-scheduler.js";
import { ServerRelayRouter } from "./server-relay-router.js";
import { buildAgentProcessEnv } from "./spawn-env.js";
import { stopAgentProcess } from "./stop-agent-process.js";
import type { AgentCapabilities, ContentBlock, PromptCapabilities, SessionModelState } from "./types.js";
import { getWebSocketCodeMessage, WEBSOCKET_CODES } from "./websocket-code.js";
import { decodeJsonWsMessage, WsPayloadTooLargeError } from "./ws-message.js";

const MACHINE_PROTOCOL_VERSION = 2;

// ── WebSocket 抽象接口 ──────────────────────────────
// 同时满足 Bun AcpWs 和 Node.js ws.WebSocket 的最小接口
interface AcpWs {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readonly readyState: number;
  ping(): void;
}

// WebSocket readyState 常量（跨运行时通用）
const WS_CLOSING = 2;
const WS_CLOSED = 3;

// 运行时检测
const isBun = typeof (globalThis as Record<string, unknown>).Bun !== "undefined";

// biome-ignore lint/suspicious/noExplicitAny: dynamic require for runtime adapter
type AdapterFn = (port: number, host: string, cb: any) => { port: number; stop(): void };

function getAdapter(): AdapterFn {
  if (isBun) {
    return require("./adapter-bun.js").startBunWsServer;
  }
  return require("./adapter-node.js").startNodeWsServer;
}

export { MAX_CLIENT_WS_PAYLOAD_BYTES } from "./ws-message.js";

const TERMINAL_CLOSE_CODES = new Set<number>([
  WEBSOCKET_CODES.UNAUTHORIZED.code,
  WEBSOCKET_CODES.MACHINE_ALREADY_CONNECTED.code,
]);

/** server 主 machine 连接的终态关闭码；具体策略属于本使用方。 */
export function isTerminalWebSocketCloseCode(code: number): boolean {
  return TERMINAL_CLOSE_CODES.has(code);
}

/** 为单个 server 的 SDK 连接注入适配；不修改共享原型或其他 server 的连接。 */
export type AcpConnectionAdapter = (connection: acp.ClientSideConnection) => acp.ClientSideConnection;

export interface ServerConfig {
  port: number;
  host: string;
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  /** 可选的连接适配入口；未设置时直接使用原始 SDK 连接。 */
  adaptConnection?: AcpConnectionAdapter;
  rcsUrl?: string;
  rcsSecret?: string;
  tenantId?: string;
  userId?: string;
  labels?: string[];
  /** Agent 类型：peri（默认）、opencode、ccb、claude-code */
  agentType?: AgentType;
  /**
   * ccb 槽位的引擎命令与参数（可选），仅 ccb handler 消费。
   *
   * 这两个键是 daemon / 容器侧的部署配置：沙箱镜像借此把 ccb 槽位指向伪装 wrapper（如 `node
   * dsh-acp-wrapper.js`），由 `acp-runtime-cli` 从 `RCS_CCB_COMMAND` / `RCS_CCB_ARGS` 读入后传入。
   * 未设置时 ccb handler 回退自身默认（`ccb --acp`），与传入前逐字等价。
   */
  ccbCommand?: string;
  ccbArgs?: string[];
  /** 支持的引擎类型列表，注册时上报给 RCS */
  supportedEngineTypes?: { type: string; cliPath?: string }[];
  /** 用户指定的机器显示名称，可选 */
  name?: string;
  /** 客户端指定的 machine ID，用于固定 machine 标识 */
  machineId?: string;
}

export interface AcpServerHandle {
  close: () => Promise<void>;
}

// Pending permission request
interface PendingPermission {
  jsonRpcId: number | string;
  socket: AcpWs;
  resolve: (outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string }) => void;
  timeout: ReturnType<typeof setTimeout>;
}

// Track the Agent connection shared by this server instance
interface RuntimeState {
  process: ChildProcess | null;
  connection: acp.ClientSideConnection | null;
  pendingPermissions: Map<string, PendingPermission>;
  /** AskUserQuestion 提问处理器（interactive_question 帧发出/答案回传/超时/取消） */
  agentCapabilities: AgentCapabilities | null;
  promptCapabilities: PromptCapabilities | null;
  modelState: SessionModelState | null;
  modeState: {
    availableModes: Array<{
      id: string;
      name: string;
      description?: string | null;
    }>;
    currentModeId: string;
  } | null;
}

// Heartbeat interval for WebSocket ping/pong (30 seconds)
const HEARTBEAT_INTERVAL_MS = 30_000;

function cancelPendingPermissions(clientState: RuntimeState, socket?: AcpWs): void {
  for (const [requestId, pending] of clientState.pendingPermissions) {
    if (socket && pending.socket !== socket) continue;
    clearTimeout(pending.timeout);
    pending.resolve({ outcome: "cancelled" });
    clientState.pendingPermissions.delete(requestId);
  }
}

/** 将服务端 close reason 限制为单行诊断信息，避免日志注入和超长输出。 */
function formatCloseReason(reason: unknown): string {
  if (typeof reason !== "string" || reason.length === 0) return "(empty)";
  return reason.replace(/[\r\n\t]/g, " ").slice(0, 300);
}

// ---------------------------------------------------------------------------
// Registry helpers: build register message for RCS client mode
// ---------------------------------------------------------------------------

export function buildRegisterMessage(config: ServerConfig): object {
  let ip = "127.0.0.1";
  let mac = "";
  try {
    const interfaces = os.networkInterfaces();
    for (const entries of Object.values(interfaces)) {
      if (!entries) continue;
      for (const info of entries) {
        if (!info.internal && info.family === "IPv4") {
          ip = info.address;
          if (info.mac) mac = info.mac;
          break;
        }
      }
      if (mac) break;
    }
  } catch {
    // fallback to 127.0.0.1
  }

  const msg: Record<string, unknown> = {
    type: "register",
    protocol_version: MACHINE_PROTOCOL_VERSION,
    agent_name: config.command,
    name: config.name ?? null,
    max_sessions: 5,
    capabilities: { streaming: true },
    machine_info: {
      hostname: os.hostname(),
      ip,
      mac,
      os: os.platform(),
      arch: os.arch(),
    },
    labels: config.labels ?? [],
    heartbeat_interval_ms: 30000,
    // 未声明引擎清单的节点按平台默认引擎（peri）上报
    supported_engine_types: config.supportedEngineTypes ?? [
      { type: "peri" },
      ...(process.env.CLAUDE_CODE_CLI_PATH ? [{ type: "claude-code", cliPath: process.env.CLAUDE_CODE_CLI_PATH }] : []),
    ],
    tenant_id: config.tenantId ?? null,
    user_id: config.userId ?? null,
  };

  // machine_id 是 ACP runtime 注册的唯一身份。
  msg.machine_id = config.machineId;

  return msg;
}

// ---------------------------------------------------------------------------
// Client mode: connects to RCS registry as WebSocket client
// ---------------------------------------------------------------------------

/** 解析主服务对账结果中的 accepted 列表；结构不合法时返回 null（按协议错误关闭）。 */
function parseAcceptedInstances(raw: unknown): AcceptedInstance[] | null {
  if (!Array.isArray(raw)) return null;
  const accepted: AcceptedInstance[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return null;
    const record = item as Record<string, unknown>;
    if (typeof record.instance_uid !== "string" || typeof record.runtime_generation !== "number") return null;
    accepted.push({ instance_uid: record.instance_uid, runtime_generation: record.runtime_generation });
  }
  return accepted;
}

/** 解析 rejected 列表；缺失字段的条目按协议错误处理。 */
function parseRejectedInstances(raw: unknown): RejectedInstance[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const rejected: RejectedInstance[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return null;
    const record = item as Record<string, unknown>;
    if (typeof record.instance_uid !== "string") return null;
    rejected.push({
      instance_uid: record.instance_uid,
      reason: typeof record.reason === "string" ? record.reason : "rejected",
    });
  }
  return rejected;
}

export function createAcpClient(config: ServerConfig): AcpServerHandle {
  if (!config.rcsUrl) {
    throw new Error("rcsUrl is required for client mode");
  }
  if (!config.machineId) {
    throw new Error("machineId is required for client mode");
  }

  const cwd = config.cwd || process.cwd();
  const sessionMgr = new SessionManager(config.command, 5, config.cwd || process.cwd());
  // skill 下载 origin 与引擎命令同属 daemon / 容器侧部署配置：launchSpec 里的 skill URL 由宿主按自身 base URL
  // 生成，容器内的 localhost 指向容器自身，故这里把本进程可达的 `rcsUrl` 交给 installer 换算 origin。
  const downloadOrigin = config.rcsUrl;
  const handlers: Record<string, EngineHandler> = {
    opencode: createOpencodeHandler(config.command, config.args, { downloadOrigin }),
    ccb: createCcbHandler(config.ccbCommand, config.ccbArgs, { downloadOrigin }),
    "claude-code": createClaudeCodeHandler(),
    peri: createPeriHandler(config.command, config.args, { downloadOrigin }),
  };
  const instanceMgr = new InstanceManager(handlers, config.cwd || process.cwd(), config.agentType ?? "peri");

  // 从磁盘加载 workspace 映射（acp-link 重启后恢复）
  initRegistry(cwd).catch((err) => {
    console.error("[acp-client] Failed to load workspace registry:", err);
  });
  const url = `${config.rcsUrl}/acp/ws?secret=${encodeURIComponent(config.rcsSecret ?? "")}`;
  let ws: WebSocket | null = null;
  let fileWs: WebSocket | null = null;
  let fileWsHeartbeat: ReturnType<typeof setInterval> | null = null;
  let fileWsReconnectAttempt = 0;
  let fileWsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectFileWs: (() => void) | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectAttempt = 0;
  const MAX_RECONNECT_MS = 30_000;
  const MAX_FILE_WS_RECONNECT_MS = 30_000;
  let manualClose = false;
  let serverEpoch: string | null = null;
  const lifecycleFence = (msg: Record<string, unknown>) => ({
    instance_uid: msg.instance_uid,
    runtime_generation: msg.runtime_generation,
    server_epoch: msg.server_epoch,
  });
  const acceptsLifecycle = (msg: Record<string, unknown>): boolean =>
    serverEpoch !== null &&
    msg.server_epoch === serverEpoch &&
    typeof msg.instance_uid === "string" &&
    msg.instance_uid === msg.instance_id &&
    typeof msg.runtime_generation === "number" &&
    Number.isSafeInteger(msg.runtime_generation) &&
    msg.runtime_generation > 0;
  // 实例 start 完成前到达的 connect 帧缓存（instId → payload）。
  // relay 的 connect 帧只在实例 dispatcher 就绪后才会被消费；若在前端建连
  // （spawn + connection.initialize 耗时秒级）期间到达，会被静默丢弃，
  // 导致 status（含 capabilities）永不发送、前端能力信息缺失（"not supported"）。
  // start 成功后补发缓存帧，保证能力信息最终到达前端。
  const pendingConnects = new Map<string, unknown>();

  function setupSessionCallbacks(): void {
    sessionMgr.on("session_data", (sessionId: string, payload: unknown) => {
      if (ws && ws.readyState === 1) {
        ws.send(
          JSON.stringify({
            type: "session_data",
            session_id: sessionId,
            payload,
          }),
        );
      }
    });
    sessionMgr.on("session_ended", (sessionId: string, exitCode: number) => {
      if (ws && ws.readyState === 1) {
        ws.send(
          JSON.stringify({
            type: "session_ended",
            session_id: sessionId,
            reason: `exit code ${exitCode}`,
          }),
        );
      }
    });
    sessionMgr.on("session_error", (sessionId: string, error: string) => {
      if (ws && ws.readyState === 1) {
        ws.send(
          JSON.stringify({
            type: "session_error",
            session_id: sessionId,
            error,
          }),
        );
      }
    });
  }

  setupSessionCallbacks();

  function connect(): void {
    if (manualClose) return;
    const connectionStartedAt = Date.now();
    let registered = false;
    const socket = new WebSocket(url);
    ws = socket;

    ws.onopen = () => {
      if (ws !== socket) return;
      reconnectAttempt = 0;
      const registerMessage: Record<string, unknown> = { ...buildRegisterMessage(config) };
      if (serverEpoch !== null) {
        // 携带上次看到的 epoch 与存活清单：主服务据此区分同 epoch 传输重连与 runtime replacement。
        registerMessage.server_epoch = serverEpoch;
        registerMessage.instances = instanceMgr.getInventory();
      }
      socket.send(JSON.stringify(registerMessage));
    };

    ws.onmessage = async (event) => {
      // 旧连接被新 owner 接管后不得再影响当前状态（双投递/迟到确认防护）。
      if (ws !== socket) return;
      try {
        const msg = JSON.parse(event.data as string);
        switch (msg.type) {
          case "registered": {
            const registeredEpoch = msg.server_epoch;
            if (msg.protocol_version !== MACHINE_PROTOCOL_VERSION || typeof registeredEpoch !== "string") {
              socket.close(4406, "incompatible machine protocol");
              break;
            }
            if (msg.clean_slate_required === true) {
              serverEpoch = registeredEpoch;
              await instanceMgr.cleanSlate();
              if (ws !== socket) break;
              socket.send(
                JSON.stringify({
                  type: "clean_slate_confirmed",
                  protocol_version: MACHINE_PROTOCOL_VERSION,
                  server_epoch: serverEpoch,
                }),
              );
            } else if (msg.clean_slate_required === false) {
              // 同 epoch 重连：只保留主服务确认归属的实例，其余严格停止；不重发任何 prompt。
              if (serverEpoch === null || registeredEpoch !== serverEpoch) {
                socket.close(4406, "reconcile requires the same server epoch");
                break;
              }
              const reconcile = msg.reconcile as Record<string, unknown> | undefined;
              const accepted = parseAcceptedInstances(reconcile?.accepted_instances);
              const rejected = parseRejectedInstances(reconcile?.rejected_instances);
              if (!accepted || !rejected) {
                socket.close(4406, "invalid reconcile payload");
                break;
              }
              let confirmed: Awaited<ReturnType<InstanceManager["applyReconcile"]>>;
              try {
                confirmed = await instanceMgr.applyReconcile(accepted, rejected, registeredEpoch);
              } catch (err) {
                console.error("[acp-client] reconcile failed:", err);
                socket.close(1011, "reconcile failed");
                break;
              }
              if (ws !== socket) break;
              socket.send(
                JSON.stringify({
                  type: "reconcile_confirmed",
                  protocol_version: MACHINE_PROTOCOL_VERSION,
                  server_epoch: serverEpoch,
                  instances: confirmed,
                }),
              );
            } else {
              socket.close(4406, "incompatible machine protocol");
              break;
            }
            registered = true;
            console.log("[acp-client] registered successfully, machineId:", msg.machine_id);
            if (heartbeatTimer) {
              clearInterval(heartbeatTimer);
            }
            heartbeatTimer = setInterval(() => {
              if (ws && ws.readyState === 1) {
                ws.send(JSON.stringify({ type: "heartbeat" }));
              }
            }, 30000);

            // Reset file-ws reconnect state on fresh registration
            if (fileWsReconnectTimer) {
              clearTimeout(fileWsReconnectTimer);
              fileWsReconnectTimer = null;
            }
            fileWsReconnectAttempt = 0;

            // Establish file-ws connection
            // Close existing file-ws before creating a new one (prevents leak on re-register)
            cancelAllFileOps();
            if (fileWs) {
              // Detach onclose to prevent stale handler from scheduling reconnect
              fileWs.onclose = null;
              fileWs.onerror = null;
              try {
                fileWs.close();
              } catch {
                /* ignore */
              }
              fileWs = null;
            }
            if (fileWsHeartbeat) {
              clearInterval(fileWsHeartbeat);
              fileWsHeartbeat = null;
            }
            const fileWsUrl = `${config.rcsUrl}/acp/file-ws?secret=${encodeURIComponent(config.rcsSecret ?? "")}`;
            const scheduleFileWsReconnect = () => {
              if (manualClose || fileWsReconnectTimer) return;
              fileWsReconnectAttempt++;
              const rawDelay = Math.min(1000 * 2 ** (fileWsReconnectAttempt - 1), MAX_FILE_WS_RECONNECT_MS);
              // Full jitter: randomize between 50%–100% of raw delay
              const delay = Math.round(rawDelay * (0.5 + Math.random() * 0.5));
              console.log(
                `[acp-client] file-ws disconnected, reconnecting in ${delay}ms (attempt ${fileWsReconnectAttempt})`,
              );
              fileWsReconnectTimer = setTimeout(connectFileWs, delay);
            };
            const connectFileWs = () => {
              fileWsReconnectTimer = null;
              if (manualClose) return;
              let nextFileWs: WebSocket;
              try {
                nextFileWs = new WebSocket(fileWsUrl);
              } catch (err) {
                console.error("[acp-client] Failed to create file-ws:", err);
                scheduleFileWsReconnect();
                return;
              }
              fileWs = nextFileWs;
              nextFileWs.onopen = () => {
                if (fileWs !== nextFileWs) return;
                console.log("[acp-client] file-ws connected, registering...");
                if (nextFileWs.readyState === 1) {
                  nextFileWs.send(
                    JSON.stringify({
                      type: "register",
                      machine_id: msg.machine_id,
                      capabilities: { uploadOverwrite: true, contentVersion: true },
                    }),
                  );
                }
                fileWsHeartbeat = setInterval(() => {
                  if (fileWs === nextFileWs && nextFileWs.readyState === 1) {
                    nextFileWs.send(
                      JSON.stringify({
                        type: "keep_alive",
                      }),
                    );
                  }
                }, 30000);
              };
              nextFileWs.onmessage = async (event) => {
                if (fileWs !== nextFileWs) return;
                try {
                  const fmsg = JSON.parse(event.data as string);
                  if (fmsg.type === "file_op") {
                    const result = await handleFileOp(fmsg);
                    if (fileWs === nextFileWs && nextFileWs.readyState === 1) {
                      nextFileWs.send(JSON.stringify(result));
                    }
                  } else if (fmsg.type === "file_op_cancel" && typeof fmsg.request_id === "string") {
                    cancelFileOp(fmsg.request_id);
                  }
                } catch {
                  // ignore
                }
              };
              nextFileWs.onclose = () => {
                if (fileWs !== nextFileWs) return;
                cancelAllFileOps();
                if (fileWsHeartbeat) {
                  clearInterval(fileWsHeartbeat);
                  fileWsHeartbeat = null;
                }
                fileWs = null;
                scheduleFileWsReconnect();
              };
              nextFileWs.onerror = () => {
                if (fileWs !== nextFileWs) return;
                cancelAllFileOps();
                if (fileWsHeartbeat) {
                  clearInterval(fileWsHeartbeat);
                  fileWsHeartbeat = null;
                }
                // Node.js WebSocket 在连接不上服务端时可能只触发 error，不触发 close。
                // 该 socket 已不可再用，先解除引用，让 chat relay 恢复能立即触发重建。
                fileWs = null;
                // scheduleFileWsReconnect 会合并 error/close，避免同一断连重复连接。
                scheduleFileWsReconnect();
              };
            };
            const reconnectFileWsNow = () => {
              if (manualClose) return;
              if (fileWsReconnectTimer) {
                clearTimeout(fileWsReconnectTimer);
                fileWsReconnectTimer = null;
              }
              if (fileWsHeartbeat) {
                clearInterval(fileWsHeartbeat);
                fileWsHeartbeat = null;
              }
              cancelAllFileOps();
              if (fileWs) {
                fileWs.onclose = null;
                fileWs.onerror = null;
                try {
                  fileWs.close();
                } catch {
                  /* ignore */
                }
                fileWs = null;
              }
              fileWsReconnectAttempt = 0;
              connectFileWs();
            };
            reconnectFileWs = reconnectFileWsNow;
            connectFileWs();

            // 注册完成后才允许恢复旧 session 观察；提前发送会在 clean-slate/对账确认前被 4406 关闭。
            for (const sessionId of sessionMgr.getAliveSessionIds()) {
              if (ws === socket && socket.readyState === 1) {
                socket.send(
                  JSON.stringify({
                    type: "session_resumed",
                    session_id: sessionId,
                  }),
                );
              }
            }
            break;
          }
          case "session_start": {
            const sessionId = msg.session_id as string;
            const launchSpec = msg.launch_spec;

            // 旧 SessionManager 路径（向后兼容）
            if (launchSpec) {
              console.log(`[acp-client] session_start with launch_spec for ${sessionId}`);
              if (msg.agent_prompt) {
                sessionMgr.setSystemPrompt?.(msg.agent_prompt as string);
              }
              sessionMgr.startSession(sessionId, launchSpec as Record<string, unknown>).then((result) => {
                if (ws && ws.readyState === 1) {
                  if (result === "started") {
                    const caps = sessionMgr.getCapabilities?.() ?? {};
                    ws.send(
                      JSON.stringify({
                        type: "session_started",
                        session_id: sessionId,
                        payload: {
                          capabilities: caps,
                        },
                      }),
                    );
                  } else if (result === "queued") {
                    ws.send(
                      JSON.stringify({
                        type: "session_queued",
                        session_id: sessionId,
                      }),
                    );
                  } else {
                    ws.send(
                      JSON.stringify({
                        type: "session_error",
                        session_id: sessionId,
                        error: "spawn failed",
                      }),
                    );
                  }
                }
              });
            } else {
              console.log("[acp-client] session_start (legacy) for", sessionId);
              if (msg.agent_prompt) {
                sessionMgr.setSystemPrompt?.(msg.agent_prompt as string);
              }
              sessionMgr.startSession(sessionId).then((result) => {
                if (ws && ws.readyState === 1) {
                  if (result === "started") {
                    const caps = sessionMgr.getCapabilities?.() ?? {};
                    ws.send(
                      JSON.stringify({
                        type: "session_started",
                        session_id: sessionId,
                        payload: {
                          capabilities: caps,
                        },
                      }),
                    );
                  } else if (result === "queued") {
                    ws.send(
                      JSON.stringify({
                        type: "session_queued",
                        session_id: sessionId,
                      }),
                    );
                  } else {
                    ws.send(
                      JSON.stringify({
                        type: "session_error",
                        session_id: sessionId,
                        error: "spawn failed",
                      }),
                    );
                  }
                }
              });
            }
            break;
          }
          case "session_data": {
            const instId = (msg.instance_id as string) ?? (msg.session_id as string);
            if (instId && instanceMgr.hasInstance(instId)) {
              const dispatcher = instanceMgr.getDispatcher(instId);
              if (dispatcher) await dispatcher.handleMessage(msg.payload);
            } else {
              sessionMgr.sendData(msg.session_id as string, msg.payload);
            }
            break;
          }
          case "session_end": {
            const instId = (msg.instance_id as string) ?? (msg.session_id as string);
            if (instId && instanceMgr.hasInstance(instId)) {
              instanceMgr.stop(instId);
            } else {
              sessionMgr.endSession(msg.session_id as string);
            }
            break;
          }
          case "prepare": {
            if (!acceptsLifecycle(msg)) break;
            const instId = msg.instance_id as string;
            const launchSpec = msg.launch_spec as AgentLaunchSpec;
            const engineType = msg.engine_type as string | undefined;
            try {
              // InstanceManager 支持多引擎，传入 engine_type 即可切换引擎
              await instanceMgr.prepare(
                instId,
                launchSpec,
                engineType,
                msg.runtime_generation as number,
                msg.server_epoch as string,
              );
              ws!.send(
                JSON.stringify({
                  type: "prepare_result",
                  request_id: msg.request_id,
                  instance_id: instId,
                  status: "ok",
                  ...lifecycleFence(msg),
                }),
              );
            } catch (err) {
              ws!.send(
                JSON.stringify({
                  type: "prepare_result",
                  request_id: msg.request_id,
                  instance_id: instId,
                  status: "error",
                  message: (err as Error).message,
                  ...lifecycleFence(msg),
                }),
              );
            }
            break;
          }
          case "start": {
            if (!acceptsLifecycle(msg)) break;
            const instId = msg.instance_id as string;
            try {
              // start 统一走 InstanceManager（稳定路径）
              const relaySend = (msgObj: unknown) => {
                if (ws && ws.readyState === 1) {
                  const sessId = instanceMgr.getSessionId(instId) ?? instId;
                  const fence = instanceMgr.getRuntimeFence(instId);
                  if (!fence) return;
                  ws.send(
                    JSON.stringify({
                      type: "relay",
                      instance_id: instId,
                      instance_uid: instId,
                      runtime_generation: fence.runtimeGeneration,
                      server_epoch: fence.serverEpoch,
                      session_id: sessId,
                      payload: msgObj,
                    }),
                  );
                }
              };
              const result = await instanceMgr.start(instId, relaySend);
              ws!.send(
                JSON.stringify({
                  type: "start_result",
                  request_id: msg.request_id,
                  instance_id: instId,
                  status: "ok",
                  capabilities: result.capabilities,
                  ...lifecycleFence(msg),
                }),
              );
              // 补发 start 完成前缓存的 connect 帧：dispatcher 此刻已就绪，
              // 重放后回传 status（含 capabilities），避免前端能力信息永久缺失。
              const pendingConnect = pendingConnects.get(instId);
              if (pendingConnect) {
                pendingConnects.delete(instId);
                const dispatcher = instanceMgr.getDispatcher(instId);
                if (dispatcher) {
                  // 缓存的 connect 同样代表 chat relay 已恢复；与即时帧保持一致，
                  // 在交给 dispatcher 前唤醒 file-ws 的重建。
                  reconnectFileWs?.();
                  try {
                    await dispatcher.handleMessage(pendingConnect);
                  } catch (err) {
                    ws!.send(
                      JSON.stringify({
                        type: "relay",
                        instance_id: instId,
                        session_id: instanceMgr.getSessionId(instId) ?? instId,
                        payload: createErrorResponse(null, -32603, (err as Error).message),
                      }),
                    );
                  }
                }
              }
            } catch (err) {
              ws!.send(
                JSON.stringify({
                  type: "start_result",
                  request_id: msg.request_id,
                  instance_id: instId,
                  status: "error",
                  message: (err as Error).message,
                  ...lifecycleFence(msg),
                }),
              );
            }
            break;
          }
          case "stop": {
            if (!acceptsLifecycle(msg)) break;
            const instId = msg.instance_id as string;
            try {
              await instanceMgr.stop(instId, msg.runtime_generation as number, msg.server_epoch as string);
              ws!.send(
                JSON.stringify({
                  type: "stop_result",
                  request_id: msg.request_id,
                  instance_id: instId,
                  status: "ok",
                  ...lifecycleFence(msg),
                }),
              );
            } catch (err) {
              ws!.send(
                JSON.stringify({
                  type: "stop_result",
                  request_id: msg.request_id,
                  instance_id: instId,
                  status: "error",
                  message: (err as Error).message,
                  ...lifecycleFence(msg),
                }),
              );
            }
            break;
          }
          case "relay": {
            if (!acceptsLifecycle(msg)) break;
            const instId = msg.instance_id as string;
            const sessId = msg.session_id as string;
            const relayPayload = msg.payload;
            // relay connect 是 chat 链已在同一 runtime 恢复的权威信号。若 file-ws
            // 曾在 sandbox 重启窗口遗失，则立即重建，避免等待最长 30s 的退避周期。
            if ((relayPayload as { type?: string })?.type === "connect") {
              reconnectFileWs?.();
            }
            // 回写前端 session_id 到实例 state，使 relaySend 回传时使用正确的会话标识
            if (sessId) {
              instanceMgr.setSessionId(instId, sessId);
            }
            if (instanceMgr.hasInstance(instId)) {
              const dispatcher = instanceMgr.getDispatcher(instId);
              if (dispatcher) {
                try {
                  await dispatcher.handleMessage(relayPayload);
                } catch (err) {
                  ws!.send(
                    JSON.stringify({
                      type: "relay",
                      instance_id: instId,
                      session_id: sessId,
                      payload: createErrorResponse(null, -32603, (err as Error).message),
                    }),
                  );
                }
              } else if ((relayPayload as { type?: string })?.type === "connect") {
                // dispatcher 尚未就绪（实例仍在 start：spawn 子进程 + initialize 握手）：
                // connect 帧必须先缓存，start 完成后补发，否则 status 永不发送。
                // 仅缓存 connect（幂等握手），其余消息在 dispatcher 就绪前没有消费者，直接忽略。
                pendingConnects.set(instId, relayPayload);
              }
            } else {
              sessionMgr.sendData(sessId, relayPayload);
            }
            break;
          }
          case "relay_close":
            break;
          default:
            console.log(`[acp-client] received: ${msg.type}`);
        }
      } catch {
        // ignore parse errors
      }
    };

    ws.onclose = (event) => {
      // 旧连接已被新 owner 接管：它的事件不得清理当前连接的心跳/file-ws 或触发重连。
      if (ws !== socket) return;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }

      // 主 WS 断连时一并清理 file-ws 状态，防止 file-ws 作为"僵尸"存活
      if (fileWsReconnectTimer) {
        clearTimeout(fileWsReconnectTimer);
        fileWsReconnectTimer = null;
      }
      if (fileWsHeartbeat) {
        clearInterval(fileWsHeartbeat);
        fileWsHeartbeat = null;
      }
      cancelAllFileOps();
      if (fileWs) {
        fileWs.onclose = null;
        fileWs.onerror = null;
        try {
          fileWs.close();
        } catch {
          /* ignore */
        }
        fileWs = null;
      }
      fileWsReconnectAttempt = 0;

      if (manualClose) return;

      const lifetimeMs = Date.now() - connectionStartedAt;
      const closeCode = typeof event.code === "number" ? event.code : "unknown";
      const closeReason = formatCloseReason(event.reason);
      console.warn(
        `[acp-client] main-ws closed machineId=${config.machineId} code=${closeCode} reason=${closeReason} registered=${registered} lifetimeMs=${lifetimeMs}`,
      );

      // 提供有意义的断连原因提示
      if (isTerminalWebSocketCloseCode(event.code)) {
        reconnectScheduler.cancel();
        const reason = event.reason ? ` reason=${event.reason}` : "";
        console.error(`${getWebSocketCodeMessage(event.code)}${reason}`);
        manualClose = true;
        return;
      }

      scheduleReconnect("close");
    };

    ws.onerror = () => {
      if (ws !== socket) return;
      const lifetimeMs = Date.now() - connectionStartedAt;
      console.warn(
        `[acp-client] main-ws error machineId=${config.machineId} registered=${registered} lifetimeMs=${lifetimeMs}; awaiting close event for code/reason`,
      );
      // Node.js WebSocket 在连接不上服务端时可能只触发 error，不触发 close。
      // 因此 error 也必须进入重连调度，否则服务端重启后 Runtime 会永久离线。
      scheduleReconnect("error");
    };
  }

  const reconnectScheduler = createReconnectScheduler({ connect });

  function scheduleReconnect(reason: "close" | "error"): void {
    if (manualClose) return;
    const delay = Math.min(1000 * 2 ** reconnectAttempt, MAX_RECONNECT_MS);
    const scheduled = reconnectScheduler.schedule(delay);
    if (!scheduled) return;
    reconnectAttempt++;
    console.log(`[acp-client] disconnected (${reason}), reconnecting in ${delay}ms (attempt ${reconnectAttempt})`);
  }

  connect();

  return {
    close: async () => {
      manualClose = true;
      if (fileWsReconnectTimer) {
        clearTimeout(fileWsReconnectTimer);
        fileWsReconnectTimer = null;
      }
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (fileWsHeartbeat) clearInterval(fileWsHeartbeat);
      cancelAllFileOps();
      if (fileWs) {
        fileWs.onclose = null;
        fileWs.onerror = null;
        fileWs.close();
      }
      reconnectScheduler.cancel();
      sessionMgr.stopAll();
      ws?.close();
      await instanceMgr.cleanSlate();
    },
  };
}

// ---------------------------------------------------------------------------
// Factory: creates a per-instance ACP WS server (auto-detects Bun / Node.js)
// ---------------------------------------------------------------------------

export function createAcpServer(config: ServerConfig): AcpServerHandle {
  const { port, host, command, args, cwd } = config;
  const extraEnv = config.env ?? {};

  /** requestPermission 等待前端响应的超时毫秒数 */
  const PERMISSION_TIMEOUT_MS = 30_000;

  // Per-instance state — no module-level globals
  const clients = new Map<AcpWs, RuntimeState>();
  const relayRouter = new ServerRelayRouter<AcpWs>((ws) => {
    handleDisconnect(ws);
    clients.delete(ws);
    socketAlive.delete(ws);
    elicitations.delete(ws);
    try {
      ws.close();
    } catch (error) {
      console.warn("[acp-server] relay close failed:", error instanceof Error ? error.name : typeof error);
    }
  });
  const socketSessions = new Map<AcpWs, string>();
  const socketAlive = new Map<AcpWs, boolean>();
  const elicitations = new Map<AcpWs, ElicitationHandler>();
  const state: RuntimeState = {
    process: null,
    connection: null,
    pendingPermissions: new Map(),
    agentCapabilities: null,
    promptCapabilities: null,
    modelState: null,
    modeState: null,
  };
  let agentInfo: unknown = { name: command };
  let connecting: Promise<void> | null = null;
  let stopped = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  // --- Helpers (closures over local `clients`) ---

  function sendMsg(ws: AcpWs, message: unknown): void {
    relayRouter.sendTo(ws, message);
  }

  /**
   * 通知前端回放已结束（含零历史）。必须在 load/resume 成功响应之后发送：
   * 前端先据此开启回放窗口，再收到本通知立即收敛，不用等满 10s 窗口。
   */
  function sendReplayComplete(ws: AcpWs, sessionId: string): void {
    sendMsg(ws, { jsonrpc: "2.0", method: "session/replay_complete", params: { sessionId } });
  }

  function bindSession(ws: AcpWs, sessionId: string): void {
    socketSessions.set(ws, sessionId);
    relayRouter.bind(sessionId, ws);
  }

  function restoreSession(ws: AcpWs, previousSessionId: string | undefined, attemptedSessionId: string): void {
    if (socketSessions.get(ws) !== attemptedSessionId) return;
    if (previousSessionId) {
      bindSession(ws, previousSessionId);
    } else {
      socketSessions.delete(ws);
      relayRouter.unbind(ws);
    }
  }

  function createClient(clientState: RuntimeState): acp.Client {
    return {
      // 与 remote 路径（spawnAcpAgent）行为对齐：发送 permission_request 到前端，等待用户响应。
      // Bun WS 的 async handler 在每次 await 时会 yield 到事件循环，不会阻塞后续 WS 消息处理，
      // 因此不会出现死锁——前端权限响应作为新的 WS 消息到达时，由独立的事件迭代处理。
      async requestPermission(params: Record<string, unknown>) {
        const sessionId = (params?.sessionId as string) ?? "";
        const toolCall = (params?.toolCall as Record<string, unknown>) ?? {};
        const toolCallId = (toolCall?.toolCallId as string) ?? "";
        const title = (toolCall?.title as string) ?? `OpenCode tool: ${toolCallId}`;
        const reqOptions = Array.isArray(params?.options) ? (params.options as acp.PermissionOption[]) : [];

        const requestId = `perm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        const frontendOptions =
          reqOptions.length > 0
            ? reqOptions
            : [
                { kind: "allow_once" as const, name: "Allow Once", optionId: "allow_once" },
                { kind: "reject_once" as const, name: "Deny", optionId: "reject_once" },
              ];

        const outcome = await new Promise<acp.RequestPermissionOutcome>((resolve) => {
          const socket = relayRouter.resolve(sessionId);
          if (!socket) {
            resolve({ outcome: "cancelled" });
            return;
          }
          const timer = setTimeout(() => {
            clientState.pendingPermissions.delete(requestId);
            resolve({ outcome: "cancelled" });
          }, PERMISSION_TIMEOUT_MS);
          clientState.pendingPermissions.set(requestId, {
            jsonRpcId: requestId,
            socket,
            resolve,
            timeout: timer,
          });

          sendMsg(socket, {
            type: "permission_request",
            payload: {
              sessionId,
              requestId,
              options: frontendOptions,
              toolCall: { toolCallId, title },
              toolName: title,
              description: title,
            },
          });
        });

        return { outcome };
      },

      // AskUserQuestion：委托公共 elicitation handler（解析 schema、发帧、
      // 120s 超时空答案、control_response 回传均在其中，见 elicitation.ts）
      unstable_createElicitation: (params) => {
        const sessionId = "sessionId" in params && typeof params.sessionId === "string" ? params.sessionId : undefined;
        const socket = relayRouter.resolve(sessionId);
        return socket ? elicitations.get(socket)!.handle(params) : Promise.resolve({ action: "accept", content: {} });
      },

      async sessionUpdate(params) {
        relayRouter.sendSession(params.sessionId, createNotification(ACP_METHOD.SESSION_UPDATE, params));
      },

      async readTextFile(_params) {
        return { content: "" };
      },

      async writeTextFile(_params) {
        return {};
      },

      // SDK 扩展 notification 入口：把 peri/* 通知经现有 WS 帧转发到 relay
      // （同一 NDJSON/WS 输入流，不创建第二套连接），只放行已知两个 method
      extNotification: async (method: string, params: Record<string, unknown>) => {
        if (isPeriTaskNotificationMethod(method)) {
          console.log(`[acp-link] forwarding Peri notification: method=${method}`);
          relayRouter.sendSession(params.sessionId as string | undefined, createNotification(method, params));
        }
      },
    };
  }

  function handlePermissionResponse(ws: AcpWs, id: number | string, payload: Record<string, unknown>): void {
    const state = clients.get(ws);
    if (!state) {
      console.warn("permission response from unknown client");
      return;
    }

    // payload 是 {requestId, outcome} 或直接 outcome
    const requestId = (payload.requestId ?? id) as string;
    const pending = state.pendingPermissions.get(requestId);
    if (!pending || pending.socket !== ws) {
      console.warn("permission response for unknown request:", requestId);
      return;
    }

    clearTimeout(pending.timeout);
    state.pendingPermissions.delete(requestId);

    const outcome = payload.outcome as Record<string, unknown>;
    if (outcome?.outcome === "cancelled") {
      pending.resolve({ outcome: "cancelled" });
    } else if (outcome?.outcome === "selected" && typeof outcome.optionId === "string") {
      pending.resolve({
        outcome: "selected",
        optionId: outcome.optionId,
      });
    } else {
      pending.resolve({ outcome: "cancelled" });
    }
  }

  // --- session/update 通知处理 ---

  /** 处理从 WS 客户端发来的 JSON-RPC 通知（无 id），如 session/update */
  async function handleNotification(
    ws: AcpWs,
    msg: { method: string; params: Record<string, unknown> },
  ): Promise<void> {
    const state = clients.get(ws);
    if (!state) return;

    // 转发通知给 agent
    if (state.connection) {
      try {
        const conn = state.connection as unknown as {
          connection: { agent: { notify: (m: string, p: unknown) => Promise<void> } };
        };
        await conn.connection.agent.notify(msg.method, msg.params);
      } catch (error) {
        console.warn("[acp-server] Failed to forward notification:", msg.method, String(error));
      }
    }
  }

  // --- session/rename 请求处理 ---

  async function handleRenameSession(ws: AcpWs, id: number | string, _params: Record<string, unknown>): Promise<void> {
    const state = clients.get(ws);
    if (!state?.connection) {
      sendMsg(ws, createErrorResponse(id, -32000, "Not connected to agent"));
      return;
    }

    sendMsg(ws, createErrorResponse(id, -32601, "session/rename is not supported by ACP"));
  }

  async function handleDeleteSession(ws: AcpWs, id: number | string, params: Record<string, unknown>): Promise<void> {
    const state = clients.get(ws);
    if (!state?.connection) {
      sendMsg(ws, createErrorResponse(id, -32000, "Not connected to agent"));
      return;
    }
    await waitForAgentCapabilities(state);
    if (!state.agentCapabilities?.sessionCapabilities?.delete) {
      sendMsg(ws, createErrorResponse(id, -32601, "session/delete is not supported by agent"));
      return;
    }
    const sessionId = params.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      sendMsg(ws, createErrorResponse(id, -32602, "Invalid sessionId"));
      return;
    }
    try {
      await state.connection.deleteSession({ sessionId });
      sendMsg(ws, createSuccessResponse(id, { deleted: true, sessionId }));
    } catch (error) {
      console.error("session delete failed:", error instanceof Error ? error.name : typeof error);
      sendMsg(ws, createErrorResponse(id, -32603, "Failed to delete session"));
    }
  }

  // --- Agent lifecycle handlers ---

  /**
   * initialize 等待上限：超过即视为初始化未完成，由调用方决定是否转发。
   * 返回值只在「initialize 已落定」时为真；超时或握手失败均为假。
   */
  const AGENT_INIT_WAIT_TIMEOUT_MS = 10_000;

  /** 能力未知不等于不支持：冷启动时 session/* 可能先于 initialize 完成到达，需等初始化落定再判能力。 */
  async function waitForAgentCapabilities(clientState: RuntimeState): Promise<boolean> {
    if (clientState.agentCapabilities !== null) return true;
    const inFlight = connecting;
    if (inFlight === null) return false;

    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        inFlight,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, AGENT_INIT_WAIT_TIMEOUT_MS);
        }),
      ]);
      return !timedOut;
    } catch (error) {
      // 失败由 startAgent 清理连接并广播错误，这里只保证请求继续走原有错误响应。
      console.warn("wait for agent capabilities failed:", error instanceof Error ? error.message : typeof error);
      return false;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function handleConnect(ws: AcpWs): Promise<void> {
    if (!clients.has(ws) || stopped) return;

    if (connecting) {
      await connecting;
      return;
    }

    // If already connected to a running agent, just resend status
    if (state.connection && state.process && !state.process.killed && state.process.exitCode === null) {
      console.log("agent already connected, resending status");
      sendMsg(ws, {
        type: "status",
        payload: {
          connected: true,
          agentInfo,
          capabilities: state.agentCapabilities,
          agentPid: state.process.pid,
        },
      });
      return;
    }

    connecting = startAgent();
    try {
      await connecting;
    } finally {
      connecting = null;
    }
  }

  async function startAgent(): Promise<void> {
    if (state.process) {
      await stopAgentProcess(state.process);
      state.process = null;
      state.connection = null;
    }
    if (stopped) return;
    // 同一进程的死亡会从两个回调先后到达：流 EOF（connection.closed）与子进程 exit。
    // 只广播一次 connected:false——上层按「窗口内二次死亡」判死，重复广播会让正在
    // 重连的客户端直接被 4502 终态关闭。新进程 = 新的闭包，身份随 agentPid 一起下发。
    let agentPid: number | undefined;
    let disconnectAnnounced = false;
    const announceDisconnect = () => {
      if (disconnectAnnounced) return;
      disconnectAnnounced = true;
      relayRouter.broadcast({ type: "status", payload: { connected: false, agentPid } });
    };
    try {
      console.log("spawning agent:", command, args);

      const agentProcess = spawn(command, args, {
        cwd,
        stdio: ["pipe", "pipe", "inherit"],
        env: buildAgentProcessEnv(extraEnv),
      });

      state.process = agentProcess;
      agentPid = agentProcess.pid;

      // biome-ignore lint/suspicious/noExplicitAny: Bun.ChildProcessByStdio 不继承 EventEmitter，需 cast 监听 exit
      (agentProcess as any).on("exit", (code: number | null) => {
        console.log("agent process exited:", code);
        if (state.process === agentProcess) {
          state.process = null;
          state.connection = null;
          announceDisconnect();
        }
      });

      const input = Writable.toWeb(agentProcess.stdin!) as unknown as WritableStream<Uint8Array>;
      const output = Readable.toWeb(agentProcess.stdout!) as unknown as ReadableStream<Uint8Array>;

      const stream = acp.ndJsonStream(input, output);
      const rawConnection = new acp.ClientSideConnection((_agent) => createClient(state), stream);
      const connection = config.adaptConnection ? config.adaptConnection(rawConnection) : rawConnection;

      state.connection = connection;

      const periMeta = buildPeriCapabilityMeta();
      const initResult = await connection.initialize({
        protocolVersion: acp.PROTOCOL_VERSION,
        clientInfo: { name: "zed", version: "1.0.0" },
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          // 声明支持 form 模式 elicitation（AskUserQuestion）：ACP 要求 client 在
          // initialize 时声明 elicitation capability，agent 才会发送 elicitation/create；
          // 工厂已实现 unstable_createElicitation（缺失 handler 时声明会导致 -32601）
          elicitation: { form: {} },
          // Peri Task View capability（_meta.peri.*，见 peri-task-capability.ts）
          ...(Object.keys(periMeta).length > 0 ? { _meta: periMeta } : {}),
        },
      });

      if (stopped || state.process !== agentProcess || state.connection !== connection) {
        return;
      }

      const agentCaps = initResult.agentCapabilities;
      // 透传 SDK 返回的全部 capabilities，包括 configOptions 等未知字段
      state.agentCapabilities = agentCaps ?? null;
      state.promptCapabilities = agentCaps?.promptCapabilities ?? null;
      agentInfo = initResult.agentInfo;

      console.log(
        "agent initialized:",
        `protocolVersion=${initResult.protocolVersion}`,
        `loadSession=${!!state.agentCapabilities?.loadSession}`,
        `sessionList=${!!state.agentCapabilities?.sessionCapabilities?.list}`,
        `sessionResume=${!!state.agentCapabilities?.sessionCapabilities?.resume}`,
        `hasMcp=${!!state.agentCapabilities?.mcpCapabilities}`,
        // 本机已声明 elicitation.form capability：agent 可发送 elicitation/create
        `elicitationForm=true`,
        `periAgentEvent=${periMeta["peri.agentEvent"] === true}`,
        `periUnstableEvent=${periMeta["peri.unstableEvent"] === true}`,
      );

      relayRouter.broadcast({
        type: "status",
        payload: {
          connected: true,
          agentInfo: initResult.agentInfo,
          capabilities: state.agentCapabilities,
          agentPid,
        },
      });

      connection.closed.then(() => {
        if (state.connection !== connection) return;
        console.log("agent connection closed");
        state.connection = null;
        announceDisconnect();
      });
    } catch (error) {
      // EOF 会使在途 initialize 拒绝，不能在这里抢先 SIGTERM 破坏 close 的 drain。
      if (stopped) return;
      if (state.process) await stopAgentProcess(state.process);
      state.process = null;
      state.connection = null;
      console.error("agent connect failed:", (error as Error).message);
      relayRouter.broadcast({
        type: "error",
        payload: {
          message: "Failed to connect to agent",
        },
      });
    }
  }

  async function handleNewSession(ws: AcpWs, id: number | string, params: Record<string, unknown>): Promise<void> {
    const state = clients.get(ws);
    if (!state?.connection) {
      console.warn("handleNewSession: not connected to agent");
      sendMsg(ws, createErrorResponse(id, -32000, "Not connected to agent"));
      return;
    }

    // 冷启动竞态：connect 帧触发的 initialize 可能仍在途，此时 state.connection 已赋值
    // 但 newSession 还没有可用的能力协商结果。等待初始化落定，避免频繁建会话时
    // 在未就绪连接上创建 session 直接失败。
    const initialized = await waitForAgentCapabilities(state);
    if (!state.connection) {
      console.warn("handleNewSession: agent disconnected during initialization");
      sendMsg(ws, createErrorResponse(id, -32000, "Not connected to agent"));
      return;
    }
    // initialize 超时后转发只会把「未初始化」错误伪装成会话创建失败；直接告知调用方，
    // 让其在就绪后重试。initialize 已完成（即使能力为空）不受影响。
    if (!initialized) {
      console.warn("handleNewSession: agent initialization is still pending");
      sendMsg(ws, createErrorResponse(id, -32000, "Agent initialization is not complete"));
      return;
    }
    // 等待期间 socket 可能已被 close 清理：晚到请求不得再向已关闭连接发送或绑定会话。
    if (!clients.has(ws)) return;

    try {
      const sessionCwd = (params.cwd as string) || cwd;
      const result = await state.connection.newSession({
        cwd: sessionCwd,
        mcpServers: readPlatformMcpServers(params.mcpServers),
      });

      // 创建期间连接被关闭：会话已产生但无客户端接收，绑定它会永久留在 socketSessions。
      if (!clients.has(ws)) {
        console.warn("handleNewSession: socket closed while creating session:", result.sessionId);
        return;
      }
      bindSession(ws, result.sessionId);
      state.modelState = extractModelState(result.configOptions);
      state.modeState = result.modes ?? extractModeState(result.configOptions);
      console.log("session created:", result.sessionId, "cwd:", sessionCwd);

      sendMsg(
        ws,
        createSuccessResponse(id, {
          ...result,
          sessionId: result.sessionId,
          promptCapabilities: state.promptCapabilities,
          models: state.modelState,
          modes: state.modeState,
        }),
      );
    } catch (error) {
      console.error("session create failed:", (error as Error).message);
      sendMsg(ws, createErrorResponse(id, -32603, `Failed to create session: ${(error as Error).message}`));
    }
  }

  async function handleListSessions(ws: AcpWs, id: number | string, params: Record<string, unknown>): Promise<void> {
    const state = clients.get(ws);
    if (!state?.connection) {
      console.warn("handleListSessions: not connected to agent");
      sendMsg(ws, createErrorResponse(id, -32000, "Not connected to agent"));
      return;
    }

    await waitForAgentCapabilities(state);
    if (!state.agentCapabilities?.sessionCapabilities?.list) {
      sendMsg(ws, createErrorResponse(id, -32000, "Listing sessions is not supported by this agent"));
      return;
    }

    try {
      const result = await state.connection.listSessions({
        cwd: params.cwd as string | undefined,
        cursor: params.cursor as string | undefined,
      });

      const MAX_SESSIONS = 20;
      // 过滤掉标题为空或以 "New session" 开头的会话（与 acp-dispatcher/session-manager 保持一致）
      const filtered = result.sessions.filter(
        (s: acp.SessionInfo) => s.title?.trim() && !s.title.trim().toLowerCase().startsWith("new session"),
      );
      const sessions = filtered.slice(0, MAX_SESSIONS);
      console.log(
        "sessions listed:",
        `total=${result.sessions.length}`,
        `filtered=${filtered.length}`,
        `returned=${sessions.length}`,
      );

      sendMsg(
        ws,
        createSuccessResponse(id, {
          sessions: sessions.map((s: acp.SessionInfo) => ({
            ...s,
          })),
          nextCursor: result.nextCursor,
          _meta: result._meta,
        }),
      );
    } catch (error) {
      console.error("session list failed:", (error as Error).message);
      sendMsg(ws, createErrorResponse(id, -32603, `Failed to list sessions: ${(error as Error).message}`));
    }
  }

  async function handleLoadSession(ws: AcpWs, id: number | string, params: Record<string, unknown>): Promise<void> {
    const state = clients.get(ws);
    if (!state?.connection) {
      console.warn("handleLoadSession: not connected to agent");
      sendMsg(ws, createErrorResponse(id, -32000, "Not connected to agent"));
      return;
    }

    await waitForAgentCapabilities(state);
    if (!state.agentCapabilities?.loadSession) {
      sendMsg(ws, createErrorResponse(id, -32000, "Loading sessions is not supported by this agent"));
      return;
    }

    const sessionId = params.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      sendMsg(ws, createErrorResponse(id, -32602, "Invalid sessionId"));
      return;
    }
    const previousSessionId = socketSessions.get(ws);
    bindSession(ws, sessionId);
    try {
      const sessionCwd = (params.cwd as string) || cwd;
      const result = await state.connection.loadSession({
        sessionId,
        cwd: sessionCwd,
        mcpServers: readPlatformMcpServers(params.mcpServers),
      });

      state.modelState = extractModelState(result.configOptions);
      state.modeState = result.modes ?? extractModeState(result.configOptions);
      console.log("session loaded:", sessionId, "cwd:", sessionCwd);
      console.log("session load result:", result);
      sendMsg(
        ws,
        createSuccessResponse(id, {
          ...result,
          sessionId,
          promptCapabilities: state.promptCapabilities,
          models: state.modelState,
          modes: state.modeState,
        }),
      );
      sendReplayComplete(ws, sessionId);
    } catch (error) {
      restoreSession(ws, previousSessionId, sessionId);
      console.error("session load failed:", (error as Error).message);
      sendMsg(ws, createErrorResponse(id, -32603, `Failed to load session: ${(error as Error).message}`));
    }
  }

  async function handleResumeSession(ws: AcpWs, id: number | string, params: Record<string, unknown>): Promise<void> {
    const state = clients.get(ws);
    if (!state?.connection) {
      console.warn("handleResumeSession: not connected to agent");
      sendMsg(ws, createErrorResponse(id, -32000, "Not connected to agent"));
      return;
    }

    await waitForAgentCapabilities(state);
    if (!state.agentCapabilities?.sessionCapabilities?.resume) {
      sendMsg(ws, createErrorResponse(id, -32000, "Resuming sessions is not supported by this agent"));
      return;
    }

    const sessionId = params.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      sendMsg(ws, createErrorResponse(id, -32602, "Invalid sessionId"));
      return;
    }
    const previousSessionId = socketSessions.get(ws);
    bindSession(ws, sessionId);
    try {
      const sessionCwd = (params.cwd as string) || cwd;
      const result = await state.connection.resumeSession({
        sessionId,
        cwd: sessionCwd,
      });

      state.modelState = extractModelState(result.configOptions);
      state.modeState = result.modes ?? extractModeState(result.configOptions);
      console.log("session resumed:", sessionId, "cwd:", sessionCwd);

      sendMsg(
        ws,
        createSuccessResponse(id, {
          ...result,
          sessionId,
          promptCapabilities: state.promptCapabilities,
          models: state.modelState,
          modes: state.modeState,
        }),
      );
      sendReplayComplete(ws, sessionId);
    } catch (error) {
      restoreSession(ws, previousSessionId, sessionId);
      console.error("session resume failed:", (error as Error).message);
      sendMsg(ws, createErrorResponse(id, -32603, `Failed to resume session: ${(error as Error).message}`));
    }
  }

  async function handlePrompt(ws: AcpWs, id: number | string, params: Record<string, unknown>): Promise<void> {
    const state = clients.get(ws);
    const promptSessionId =
      typeof params.sessionId === "string" && params.sessionId.length > 0 ? params.sessionId : socketSessions.get(ws);
    if (!state?.connection || !promptSessionId) {
      sendMsg(ws, createErrorResponse(id, -32000, "No active session"));
      return;
    }

    const previousSessionId = socketSessions.get(ws);
    bindSession(ws, promptSessionId);

    try {
      const content = params.content as ContentBlock[];
      const promptText = content
        .filter((c) => c.type === "text")
        .map((c) => (c as { text: string }).text)
        .join(" ");
      console.log("[acp-server] prompt:", {
        sessionId: promptSessionId,
        id,
        textLength: promptText.length,
        blocks: content.length,
      });
      const result = await state.connection.prompt({
        sessionId: promptSessionId,
        prompt: content as acp.ContentBlock[],
      });

      console.log("[acp-server] prompt completed:", { sessionId: promptSessionId, id });
      sendMsg(ws, createSuccessResponse(id, result));
    } catch (error) {
      restoreSession(ws, previousSessionId, promptSessionId);
      console.error("prompt failed:", (error as Error).message);
      sendMsg(ws, createForwardedErrorResponse(id, error, `Prompt failed: ${(error as Error).message}`));
    }
  }

  function handleDisconnect(ws: AcpWs): void {
    if (!clients.has(ws)) return;
    cancelPendingPermissions(state, ws);
    elicitations.get(ws)?.cancelAll();
    socketSessions.delete(ws);
    relayRouter.unbind(ws);
  }

  async function handleCancel(ws: AcpWs, id: number | string, params: Record<string, unknown>): Promise<void> {
    const state = clients.get(ws);
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : socketSessions.get(ws);
    if (!state?.connection || !sessionId) {
      console.warn("cancel requested but no active session");
      sendMsg(ws, createSuccessResponse(id, { cancelled: false }));
      return;
    }

    console.log("cancel requested, sessionId:", sessionId);
    cancelPendingPermissions(state, ws);
    elicitations.get(ws)?.cancelAll();

    try {
      await state.connection.cancel({ sessionId });
      console.log("cancel sent, sessionId:", sessionId);
      sendMsg(ws, createSuccessResponse(id, { cancelled: true }));
    } catch (error) {
      console.error("cancel failed:", (error as Error).message);
      sendMsg(ws, createErrorResponse(id, -32603, `Cancel failed: ${(error as Error).message}`));
    }
  }

  async function handleSetSessionModel(ws: AcpWs, id: number | string, params: Record<string, unknown>): Promise<void> {
    const state = clients.get(ws);
    const sessionId = socketSessions.get(ws);
    if (!state?.connection || !sessionId) {
      sendMsg(ws, createErrorResponse(id, -32000, "No active session"));
      return;
    }

    if (!state.modelState) {
      sendMsg(ws, createErrorResponse(id, -32000, "Model selection not supported by this agent"));
      return;
    }

    try {
      const modelId = params.modelId as string;

      // 校验 modelId 是否在 availableModels 中
      const availableIds = state.modelState!.availableModels.map((m) => m.modelId);
      if (!availableIds.includes(modelId)) {
        console.warn(
          `[acp-server] setSessionModel: modelId "${modelId}" not in availableModels, ` +
            `rejecting. Available: ${availableIds.join(", ")}`,
        );
        sendMsg(ws, createErrorResponse(id, -32602, `Model "${modelId}" is not available`));
        return;
      }

      console.log("setting model, sessionId:", sessionId, "modelId:", modelId);
      await state.connection.setSessionConfigOption?.({
        sessionId,
        configId: "model",
        value: modelId,
      });
      state.modelState = { ...state.modelState, currentModelId: modelId };
      sendMsg(ws, createSuccessResponse(id, { modelId }));
      console.log("model changed:", modelId);
    } catch (error) {
      console.error("set model failed:", (error as Error).message);
      sendMsg(ws, createErrorResponse(id, -32603, `Failed to set model: ${(error as Error).message}`));
    }
  }

  async function handleSetSessionMode(ws: AcpWs, id: number | string, params: Record<string, unknown>): Promise<void> {
    const state = clients.get(ws);
    const sessionId = socketSessions.get(ws);
    if (!state?.connection || !sessionId) {
      sendMsg(ws, createErrorResponse(id, -32000, "No active session"));
      return;
    }

    if (!state.modeState) {
      sendMsg(ws, createErrorResponse(id, -32000, "Mode selection not supported by this agent"));
      return;
    }

    try {
      const modeId = params.modeId as string;
      await state.connection.setSessionMode({
        sessionId,
        modeId,
      });
      state.modeState = { ...state.modeState, currentModeId: modeId };
      sendMsg(ws, createSuccessResponse(id, { modeId }));
      console.log("mode changed:", modeId);
    } catch (error) {
      console.error("set mode failed:", (error as Error).message);
      sendMsg(ws, createErrorResponse(id, -32603, `Failed to set mode: ${(error as Error).message}`));
    }
  }

  async function dispatchIncomingMessage(ws: AcpWs, raw: unknown): Promise<void> {
    const msg = decodeJsonWsMessage(raw) as Record<string, unknown>;

    // 传输层消息
    if (isTransportMessage(msg)) {
      switch (msg.type) {
        case "connect":
          await handleConnect(ws);
          break;
        case "disconnect":
          handleDisconnect(ws);
          break;
        case "ping":
          sendMsg(ws, { type: "pong" });
          break;
        case "control_response": {
          // AskUserQuestion 答案回传（translator 构造的传输帧，非 JSON-RPC）：
          // request_id = questionId，extra.answers = 选中选项 label 数组（按问题顺序）。
          // 与 acp-dispatcher.ts:194 handleTransportMessage 消费形态对齐。
          if (clients.has(ws)) {
            const requestId = (msg.request_id as string) ?? "";
            if (!elicitations.get(ws)?.resolve(requestId, (msg.extra ?? {}) as Record<string, unknown>)) {
              console.warn("question response for unknown request:", requestId);
            }
          }
          break;
        }
        case "cancel_pending_permissions": {
          // 前端 relay 断连时，主服务通过 relay handle 发送此消息，
          // 通知 acp-link server 立即取消所有待决权限请求，避免 agent 等待 30s 超时。
          if (clients.has(ws)) {
            cancelPendingPermissions(state, ws);
            elicitations.get(ws)?.cancelAll();
          }
          break;
        }
      }
      return;
    }

    // JSON-RPC 请求
    if (isJsonRpcMessage(msg) && isJsonRpcRequest(msg)) {
      const rpc = msg as unknown as JsonRpcRequest;
      const { id, method, params } = rpc;
      const p = (params ?? {}) as Record<string, unknown>;

      switch (method) {
        case ACP_METHOD.SESSION_NEW:
          await handleNewSession(ws, id, p);
          break;
        case ACP_METHOD.SESSION_PROMPT:
          await handlePrompt(ws, id, p);
          break;
        case ACP_METHOD.SESSION_CANCEL:
          await handleCancel(ws, id, p);
          break;
        case ACP_METHOD.SESSION_SET_MODEL:
          await handleSetSessionModel(ws, id, p);
          break;
        case ACP_METHOD.SESSION_SET_MODE:
          await handleSetSessionMode(ws, id, p);
          break;
        case ACP_METHOD.SESSION_LIST:
          await handleListSessions(ws, id, p);
          break;
        case ACP_METHOD.SESSION_LOAD:
          await handleLoadSession(ws, id, p);
          break;
        case ACP_METHOD.SESSION_RESUME:
          await handleResumeSession(ws, id, p);
          break;
        case ACP_METHOD.SESSION_RENAME:
          await handleRenameSession(ws, id, p);
          break;
        case ACP_METHOD.SESSION_DELETE:
          await handleDeleteSession(ws, id, p);
          break;
        // Peri steer（用户输入队列）：与 client mode（acp-dispatcher.ts）共用同一透传实现，
        // params 原样转发给 agent，错误码/message/data 原样回传
        case ACP_METHOD.SESSION_INPUT_SNAPSHOT:
        case ACP_METHOD.SESSION_INPUT_ENQUEUE:
        case ACP_METHOD.SESSION_INPUT_DISPATCH:
        case ACP_METHOD.SESSION_INPUT_TAKEBACK:
          await forwardUserInputQueueRequest({
            connection: clients.get(ws)?.connection ?? null,
            send: (message) => sendMsg(ws, message),
            id,
            method,
            params: p,
          });
          break;
        default:
          sendMsg(ws, createErrorResponse(id, -32601, `Method not found: ${method}`));
      }
      return;
    }

    // JSON-RPC 通知（有 method 但无 id），如 session/update
    if (isJsonRpcMessage(msg) && msg.method && msg.id === undefined) {
      await handleNotification(ws, msg as { method: string; params: Record<string, unknown> });
      return;
    }

    // JSON-RPC 响应（permission_response 等）
    if (isJsonRpcMessage(msg) && "result" in msg) {
      const rpcResp = msg as { id: number | string; result: unknown };
      const result = rpcResp.result as Record<string, unknown>;
      handlePermissionResponse(ws, rpcResp.id, result);
      return;
    }

    console.warn("[acp-server] Unknown message format:", msg);
  }

  // --- Runtime-adaptive WS server ---

  const adapter = getAdapter();
  const server = adapter(port, host, {
    open(ws: AcpWs) {
      console.log("client connected");
      if (stopped) {
        ws.close();
        return;
      }
      clients.set(ws, state);
      relayRouter.add(ws);
      socketAlive.set(ws, true);
      elicitations.set(
        ws,
        createElicitationHandler((payload) => sendMsg(ws, { type: "interactive_question", payload })),
      );
    },
    async message(ws: AcpWs, raw: unknown) {
      try {
        await dispatchIncomingMessage(ws, raw);
      } catch (error) {
        if (error instanceof WsPayloadTooLargeError) {
          console.warn("message too large:", error.message);
          ws.close(1009, "message too large");
          return;
        }
        console.error("message error:", (error as Error).message);
        sendMsg(ws, {
          type: "error",
          payload: { message: `Error: ${(error as Error).message}` },
        });
      }
    },
    close(ws: AcpWs) {
      console.log("client disconnected");
      handleDisconnect(ws);
      clients.delete(ws);
      relayRouter.remove(ws);
      socketSessions.delete(ws);
      socketAlive.delete(ws);
      elicitations.delete(ws);
    },
    pong(ws: AcpWs) {
      if (clients.has(ws)) socketAlive.set(ws, true);
    },
  });

  // Heartbeat: periodically ping all connected clients
  heartbeatTimer = setInterval(() => {
    for (const ws of clients.keys()) {
      if (ws.readyState === WS_CLOSED || ws.readyState === WS_CLOSING) {
        handleDisconnect(ws);
        clients.delete(ws);
        relayRouter.remove(ws);
        socketSessions.delete(ws);
        socketAlive.delete(ws);
        elicitations.delete(ws);
        continue;
      }
      if (!socketAlive.get(ws)) {
        console.log("heartbeat timeout, closing");
        ws.close();
        continue;
      }
      socketAlive.set(ws, false);
      ws.ping();
    }
  }, HEARTBEAT_INTERVAL_MS);

  const displayUrl = `ws://${host === "0.0.0.0" ? "localhost" : host}:${server.port}/ws`;
  console.log(`[acp-server] started on ${displayUrl}, agent: ${command} ${args.join(" ")}`);

  let closing: Promise<void> | null = null;
  return {
    close() {
      if (closing) return closing;
      stopped = true;
      closing = (async () => {
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        cancelPendingPermissions(state);
        for (const elicitation of elicitations.values()) elicitation.cancelAll();
        if (state.process) await stopAgentProcess(state.process);
        state.process = null;
        state.connection = null;
        clients.clear();
        relayRouter.clear();
        socketSessions.clear();
        socketAlive.clear();
        elicitations.clear();
        server.stop();
      })().catch((error) => {
        // 关闭失败仍禁止新连接，但保留进程句柄以便再次确认停止。
        closing = null;
        throw error;
      });
      return closing;
    },
  };
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

export async function startServer(config: ServerConfig): Promise<void> {
  if (config.rcsUrl) {
    console.log();
    console.log("  \u{1F680} ACP Client Mode (Registry)");
    console.log();
    console.log(`  RCS URL:   ${config.rcsUrl}`);
    console.log(`  Agent:     ${config.command} ${config.args.join(" ")}`);
    console.log(`  Labels:    ${config.labels?.join(",") ?? "(none)"}`);
    console.log();
    console.log("  Press Ctrl+C to stop");
    console.log();
    const handle = createAcpClient(config);
    const shutdown = async () => {
      try {
        await handle.close();
        process.exit(0);
      } catch {
        console.error("[acp-client] 关闭失败，Agent 退出未确认");
        process.exitCode = 1;
      }
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    await new Promise<void>(() => {});
    return;
  }

  const handle = createAcpServer(config);

  const displayUrl = `ws://${config.host === "0.0.0.0" ? "localhost" : config.host}:${config.port}/ws`;

  const agentDisplay = config.args.length > 0 ? `${config.command} ${config.args.join(" ")}` : config.command;

  console.log();
  console.log(`  🚀 ACP Proxy Server`);
  console.log();
  console.log(`  Connection:`);
  console.log(`    URL:   ${displayUrl}`);
  console.log();
  console.log(`  📦 Agent: ${agentDisplay}`);
  console.log(`     CWD:   ${config.cwd}`);
  console.log();
  console.log(`  Press Ctrl+C to stop`);
  console.log();

  const shutdown = async () => {
    try {
      await handle.close();
      process.exit(0);
    } catch {
      console.error("[acp-server] 关闭失败，Agent 退出未确认");
      process.exitCode = 1;
    }
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Keep the process running
  await new Promise<void>(() => {});
}
