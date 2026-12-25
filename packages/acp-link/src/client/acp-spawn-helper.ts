import { type ChildProcess, spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { createElicitationHandler } from "../elicitation.js";
import { ACP_METHOD, createNotification } from "../json-rpc.js";
import { buildPeriCapabilityMeta, isPeriTaskNotificationMethod } from "../peri-task-capability.js";
import { buildAgentProcessEnv } from "../spawn-env.js";
import { stopAgentProcess } from "../stop-agent-process.js";

/** 仅提取安全的事件 discriminator，诊断日志不得输出 event_json 内容。 */
function readPeriAgentEventType(eventJson: unknown): string {
  if (typeof eventJson !== "string") return "missing";
  try {
    const event = JSON.parse(eventJson) as { type?: unknown };
    return typeof event.type === "string" ? event.type : "missing";
  } catch {
    return "invalid";
  }
}

export interface SpawnResult {
  process: ChildProcess;
  connection: acp.ClientSideConnection;
  capabilities: Record<string, unknown>;
  /**
   * 处理前端返回的权限响应，匹配 requestPermission 创建的待决 Promise。
   * caller 应将其桥接到 AcpDispatcher，使前端响应能路由回 opencode 的 requestPermission。
   */
  resolvePermissionOutcome: (requestId: string, outcome: acp.RequestPermissionOutcome) => boolean;
  /**
   * 处理前端返回的 elicitation 答案（control_response 帧），匹配
   * unstable_createElicitation 创建的待决 Promise。caller 应桥接到
   * AcpDispatcher 的 onControlResponse。返回 false 表示 requestId 不匹配。
   */
  resolveQuestionAnswer: (requestId: string, extra: Record<string, unknown> | undefined) => boolean;
}

/** pending 超时毫秒数：超过此时间未收到前端响应则自动取消 */
const PERMISSION_TIMEOUT_MS = 30_000;

/**
 * spawn ACP 子进程并初始化 ClientSideConnection。
 * opencode 和 ccb handler 共用此逻辑。
 */
export async function spawnAcpAgent(
  executable: string,
  args: string[],
  workspace: string,
  launchSpecEnv: Record<string, string> | undefined,
  send: (message: unknown) => void,
  initializeTimeoutMs = 30_000,
): Promise<SpawnResult> {
  const spawnEnv = buildAgentProcessEnv(launchSpecEnv);

  const proc = spawn(executable, args, {
    cwd: workspace,
    stdio: ["pipe", "pipe", "inherit"],
    env: spawnEnv,
  });

  const input = Writable.toWeb(proc.stdin!) as unknown as WritableStream<Uint8Array>;
  const output = Readable.toWeb(proc.stdout!) as unknown as ReadableStream<Uint8Array>;
  const stream = acp.ndJsonStream(input, output);

  // pending 权限请求 — requestPermission 创建，resolvePermissionOutcome 消费
  const pendingPermissions = new Map<
    string,
    {
      resolve: (outcome: acp.RequestPermissionOutcome) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  // elicitation 提问（AskUserQuestion）— unstable_createElicitation 创建，
  // resolveQuestionAnswer（onControlResponse 桥接）消费；实现见 elicitation.ts
  const elicitation = createElicitationHandler((payload) => {
    send({ type: "interactive_question", payload });
  });

  /** 桥接函数：当 AcpDispatcher 收到前端权限响应时调用 */
  const resolvePermissionOutcome = (requestId: string, outcome: acp.RequestPermissionOutcome): boolean => {
    // "__cancel_all__" 哨兵：批量取消所有待决权限请求。
    // 当前端 relay 全部断开时，AcpDispatcher 通过 onPermissionOutcome 回调
    // 传入此哨兵，一次性清除 spawnAcpAgent 侧的所有 pending 权限请求。
    if (requestId === "__cancel_all__") {
      for (const [_key, pending] of pendingPermissions) {
        clearTimeout(pending.timer);
        pending.resolve({ outcome: "cancelled" });
      }
      pendingPermissions.clear();
      elicitation.cancelAll();
      return true;
    }
    const pending = pendingPermissions.get(requestId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    pendingPermissions.delete(requestId);
    pending.resolve(outcome);
    return true;
  };

  /** 桥接函数：当 AcpDispatcher 收到 elicitation 答案（control_response 帧）时调用 */
  const resolveQuestionAnswer = (requestId: string, extra: Record<string, unknown> | undefined): boolean =>
    elicitation.resolve(requestId, extra);

  const connection = new acp.ClientSideConnection(
    () => ({
      unstable_createElicitation: elicitation.handle,
      requestPermission: async (params: Record<string, unknown>) => {
        // ACP spec: params 包含 sessionId、options、toolCall
        const sessionId = (params?.sessionId as string) ?? (params as { session_id?: string }).session_id ?? "";
        const toolCall = (params?.toolCall as Record<string, unknown>) ?? {};
        const toolCallId = (toolCall?.toolCallId as string) ?? (toolCall?.tool_call_id as string) ?? "";
        const title = (toolCall?.title as string) ?? `OpenCode tool: ${toolCallId}`;
        const reqOptions = Array.isArray(params?.options) ? (params.options as acp.PermissionOption[]) : [];

        // 生成唯一 requestId（前端 response 通过此 id 匹配）
        const requestId = `perm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        // 透传 opencode 定义的选项，附加 reject_once 兜底
        const frontendOptions =
          reqOptions.length > 0
            ? reqOptions
            : [
                { kind: "allow_once" as const, name: "Allow Once", optionId: "allow_once" },
                { kind: "reject_once" as const, name: "Deny", optionId: "reject_once" },
              ];

        const outcome = await new Promise<acp.RequestPermissionOutcome>((resolve) => {
          const timer = setTimeout(() => {
            console.log(`[acp-spawn-helper] requestPermission TIMEOUT: requestId=${requestId}`);
            pendingPermissions.delete(requestId);
            resolve({ outcome: "cancelled" });
          }, PERMISSION_TIMEOUT_MS);
          pendingPermissions.set(requestId, { resolve, timer });

          send({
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
      sessionUpdate: async (params: Record<string, unknown>) => {
        send(createNotification(ACP_METHOD.SESSION_UPDATE, params));
      },
      readTextFile: async () => ({ content: "" }),
      writeTextFile: async () => ({}),
      // SDK 扩展 notification 入口（Client.extNotification）：捕获标准方法之外的
      // peri/* notification（SDK legacyClientApp 对未知 notification 的透传机制）。
      // 只放行已知两个 method 并经现有 send → relay 转发，不创建第二套连接。
      extNotification: async (method: string, params: Record<string, unknown>) => {
        if (isPeriTaskNotificationMethod(method)) {
          const eventType =
            method === "peri/unstable_event"
              ? typeof params.event === "string"
                ? params.event
                : "missing"
              : readPeriAgentEventType(params.event_json);
          console.log(
            `[acp-spawn-helper] forwarding Peri notification: method=${method} event=${eventType} hasSessionId=${typeof params.sessionId === "string"}`,
          );
          send(createNotification(method, params));
        }
      },
    }),
    stream,
  );

  const periMeta = buildPeriCapabilityMeta();
  const initializing = connection.initialize({
    protocolVersion: acp.PROTOCOL_VERSION,
    clientInfo: { name: "rcs-remote", version: "1.0.0" },
    clientCapabilities: {
      fs: { readTextFile: true, writeTextFile: true },
      // 声明支持 form 模式 elicitation（AskUserQuestion）：ACP 要求 client 在
      // initialize 时声明 elicitation capability，agent 才会发送 elicitation/create；
      // 工厂已实现 unstable_createElicitation（缺失 handler 时声明会导致 -32601）
      elicitation: { form: {} },
      // Peri Task View capability（_meta.peri.*）：声明后 Peri 才发射
      // peri/agent_event 与 peri/unstable_event（caps gating，见 peri_caps.rs）
      ...(Object.keys(periMeta).length > 0 ? { _meta: periMeta } : {}),
    },
  });
  // 同实例 stop 排在 start 后。未交付给 handler 的进程必须在握手失败时由这里回收。
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("ACP initialization timed out")), initializeTimeoutMs);
  });
  const initResult = await Promise.race([initializing, timeout])
    .catch(async (error: unknown) => {
      try {
        await stopAgentProcess(proc);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "ACP initialization and cleanup failed");
      }
      throw error;
    })
    .finally(() => clearTimeout(timer));
  console.log(
    "[acp-spawn-helper] agent initialized:",
    `protocolVersion=${initResult.protocolVersion}`,
    `elicitationForm=true`,
    `periAgentEvent=${periMeta["peri.agentEvent"] === true}`,
    `periUnstableEvent=${periMeta["peri.unstableEvent"] === true}`,
  );

  return {
    process: proc,
    connection,
    capabilities: (initResult.agentCapabilities as Record<string, unknown>) ?? {},
    resolvePermissionOutcome,
    resolveQuestionAnswer,
  };
}
