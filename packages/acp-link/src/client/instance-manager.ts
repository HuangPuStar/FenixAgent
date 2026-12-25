import type { ChildProcess } from "node:child_process";
import type { EventEmitter } from "node:events";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { type AgentLaunchSpec, bindWorkspaceFiles } from "@fenix/plugin-sdk";
import { type AcpDispatcher, type AcpSessionState, createAcpSessionState } from "../acp-dispatcher.js";
import { stopAgentProcess } from "../stop-agent-process.js";
import {
  acquireWorkspace,
  registerWorkspace,
  retryWorkspacePersistence,
  type WorkspaceLease,
} from "./workspace-registry.js";

// 四种引擎类型
export type AgentType = "opencode" | "ccb" | "claude-code" | "peri";

// ── EngineHandler 接口 ────────────────────────────────────────

/** 引擎 start 阶段的上下文，handler 需要写入 state 的 connection/dispatcher/process 等字段 */
export interface EngineStartContext {
  state: InstanceState;
  instanceId: string;
  /** 发送回调，已由 InstanceManager.start() 包裹 relay 信封 */
  send: (message: unknown) => void;
}

/**
 * 引擎 handler：每种引擎类型提供自己的 prepare / start / stop 实现。
 * 实现类放在各自的 plugin 包中（@fenix/opencode、@fenix/ccb、@fenix/claude-code、@fenix/peri），
 * InstanceManager 只做调度，不感知具体引擎逻辑。
 */
export interface EngineHandler {
  /** 准备 workspace 配置文件 */
  prepareWorkspace(workspace: string, launchSpec: AgentLaunchSpec, signal?: AbortSignal): Promise<void>;
  /** 启动引擎实例，返回 capabilities */
  startInstance(ctx: EngineStartContext): Promise<{ capabilities: Record<string, unknown> }>;
  /** 停止引擎实例（可选，默认只清理 state） */
  stopInstance?(state: InstanceState): Promise<void>;
}

// ── InstanceState ─────────────────────────────────────────────

interface InstanceState {
  instanceId: string;
  launchSpec: AgentLaunchSpec;
  workspace: string;
  lease?: WorkspaceLease;
  stopping: boolean;
  process: ChildProcess | null;
  connection: acp.ClientSideConnection | null;
  capabilities: Record<string, unknown> | null;
  sessionState: AcpSessionState;
  dispatcher: AcpDispatcher | null;
  agentType: AgentType;
  /** 前端 relay 连接的 sessionId，用于 relaySend 回传时匹配正确的会话 */
  sessionId: string | null;
  /** 当前 runtime fence；所有异步 stop/session 输出必须与该世代匹配。 */
  runtimeGeneration: number;
  serverEpoch: string;
}

interface Preparation {
  runtimeGeneration: number;
  serverEpoch: string;
  controller: AbortController;
}

// ── InstanceManager ───────────────────────────────────────────

/**
 * 远程实例管理器。
 * 处理 prepare（装配环境）→ start（启动引擎）→ stop（清理）的完整生命周期。
 *
 * 引擎相关逻辑通过 EngineHandler 接口委托给各 plugin 包实现，
 * InstanceManager 自身只负责实例状态管理和公共流程（workspace 创建、注册等）。
 */
export class InstanceManager {
  private instances = new Map<string, InstanceState>();
  private readonly preparations = new Map<string, Set<Preparation>>();
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly workspaceRoot: string;
  private readonly defaultEngine: string;
  private readonly handlers: Map<string, EngineHandler>;

  /**
   * @param handlers 引擎类型 → EngineHandler 的映射，如 { opencode: ..., ccb: ..., "claude-code": ..., peri: ... }
   * @param workspaceRoot workspace 根目录
   * @param defaultEngine 默认引擎类型（未指定 engineType 时使用）
   */
  constructor(
    handlers: Record<string, EngineHandler>,
    workspaceRoot: string,
    defaultEngine = "peri",
    private readonly timeouts: { prepareMs?: number; cancelMs?: number } = {},
  ) {
    this.handlers = new Map(Object.entries(handlers));
    this.workspaceRoot = workspaceRoot;
    this.defaultEngine = defaultEngine;
  }

  private getHandler(engineType?: string): EngineHandler {
    const type = engineType ?? this.defaultEngine;
    const handler = this.handlers.get(type);
    if (!handler) {
      throw new Error(`Unknown engine type: ${type}. Available: ${[...this.handlers.keys()].join(", ")}`);
    }
    return handler;
  }

  // 同一实例的 refresh、换代与清场必须排队，不同实例仍可并行准备。
  private serialize<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.pending.get(id);
    const result = (previous ? previous.then(operation, operation) : operation()).finally(() => {
      if (this.pending.get(id) === result) this.pending.delete(id);
    });
    this.pending.set(id, result);
    return result;
  }

  prepare(
    instanceId: string,
    launchSpec: AgentLaunchSpec,
    engineType: string | undefined,
    runtimeGeneration: number,
    serverEpoch: string,
  ): Promise<void> {
    // 入队就登记，确保 stop 也能取消尚未轮到的刷新，且不影响后提交的新任务。
    const tasks = this.preparations.get(instanceId) ?? new Set<Preparation>();
    const controller = new AbortController();
    const task = { runtimeGeneration, serverEpoch, controller };
    tasks.add(task);
    this.preparations.set(instanceId, tasks);
    const timer = setTimeout(
      () => controller.abort(new Error("Workspace preparation timed out")),
      // 主服务 prepare 在 60 秒后放弃等待，预留清理和回传时间。
      this.timeouts.prepareMs ?? 55_000,
    );
    return this.serialize(instanceId, async () => {
      try {
        await this.prepareInstance(instanceId, launchSpec, engineType, task);
      } finally {
        clearTimeout(timer);
        tasks.delete(task);
        if (!tasks.size) this.preparations.delete(instanceId);
      }
    });
  }

  private async prepareInstance(
    instanceId: string,
    launchSpec: AgentLaunchSpec,
    engineType: string | undefined,
    { runtimeGeneration, serverEpoch, controller: { signal } }: Preparation,
  ): Promise<void> {
    signal.throwIfAborted();
    const effectiveType = (engineType ?? this.defaultEngine) as AgentType;
    const handler = this.getHandler(effectiveType);
    const workspace = this.resolveWorkspace(launchSpec);
    // 传输 DTO 在机器边界重定位，start 与 refresh 保存的都是实际 workspace 的环境快照。
    launchSpec = bindWorkspaceFiles(launchSpec, workspace);
    const existing = this.instances.get(instanceId);
    if (existing && existing.serverEpoch === serverEpoch && existing.runtimeGeneration > runtimeGeneration) {
      throw new Error("Agent runtime fence mismatch; prepare rejected");
    }
    if (existing && (existing.runtimeGeneration !== runtimeGeneration || existing.serverEpoch !== serverEpoch)) {
      await this.stopInstance(instanceId, existing.runtimeGeneration, existing.serverEpoch);
    }
    signal.throwIfAborted();
    const current = this.instances.get(instanceId);
    if (current?.stopping) throw new Error("Instance cleanup pending");

    if (current?.agentType !== undefined && current.agentType !== effectiveType) {
      throw new Error(`Cannot change engine type for running instance ${instanceId}`);
    }
    if (current?.workspace !== undefined && current.workspace !== workspace) {
      throw new Error(`Cannot change workspace for running instance ${instanceId}`);
    }

    const environmentId = launchSpec.environmentId;
    const lease = current?.lease ?? (environmentId ? acquireWorkspace(environmentId, workspace) : undefined);
    try {
      await mkdir(workspace, { recursive: true });
      if (environmentId) await registerWorkspace(environmentId, workspace);
      signal.throwIfAborted();
      await handler.prepareWorkspace(workspace, launchSpec, signal);
      signal.throwIfAborted();
    } catch (error) {
      if (!current) {
        try {
          await lease?.release();
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "Workspace preparation and cleanup failed");
        }
      }
      throw error;
    }

    if (current) {
      // 在线实例刷新只替换配置快照，必须保留 process/connection/dispatcher/sessionState；
      // 否则下一条 session/new 会因 dispatcher 被清空而无法送达现有 Agent 进程。
      current.launchSpec = launchSpec;
      console.log(`[instance-manager] refreshed: ${instanceId} at ${workspace} (type=${effectiveType})`);
      return;
    }

    this.instances.set(instanceId, {
      instanceId,
      launchSpec,
      workspace,
      lease,
      stopping: false,
      process: null,
      connection: null,
      capabilities: null,
      sessionState: createAcpSessionState(),
      dispatcher: null,
      agentType: effectiveType,
      sessionId: null,
      runtimeGeneration,
      serverEpoch,
    });

    console.log(`[instance-manager] prepared: ${instanceId} at ${workspace} (type=${effectiveType})`);
  }

  async start(
    instanceId: string,
    send: (message: unknown) => void,
    runtimeGeneration?: number,
    serverEpoch?: string,
  ): Promise<{ capabilities: Record<string, unknown> }> {
    return this.serialize(instanceId, async () => {
      const state = this.instances.get(instanceId);
      if (!state) throw new Error(`Instance ${instanceId} not prepared`);
      if (
        runtimeGeneration !== undefined &&
        (state.runtimeGeneration !== runtimeGeneration || state.serverEpoch !== serverEpoch)
      )
        throw new Error("Agent runtime fence mismatch; start rejected");
      if (state.stopping) throw new Error("Instance cleanup pending");
      if (state.capabilities) return { capabilities: state.capabilities };
      const handler = this.getHandler(state.agentType);
      const result = await handler.startInstance({ state, instanceId, send }).catch(async (error: unknown) => {
        try {
          await this.stopInstance(instanceId, state.runtimeGeneration, state.serverEpoch);
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "Instance startup and cleanup failed");
        }
        throw error;
      });
      state.capabilities = result.capabilities;
      if (state.lease) state.lease.running = true;
      if (state.process) {
        // Bun 的 ChildProcess 类型缺少 EventEmitter 成员。旧代迟到的退出不能清理后继实例。
        const child = state.process as unknown as Pick<EventEmitter, "once">;
        const exited = () => {
          if (state.lease) state.lease.running = false;
          void this.serialize(instanceId, async () => {
            if (this.instances.get(instanceId) === state) await this.stopInstance(instanceId);
          }).catch((error) => console.error("[instance-manager] exit cleanup failed", error));
        };
        if (state.process.exitCode != null || state.process.signalCode != null) exited();
        else child.once("exit", exited);
      }
      return result;
    });
  }

  stop(instanceId: string, runtimeGeneration?: number, serverEpoch?: string): Promise<void> {
    const tasks = this.preparations.get(instanceId);
    const cancelled = [...(tasks ?? [])].filter(
      (task) =>
        runtimeGeneration === undefined ||
        (task.runtimeGeneration === runtimeGeneration && task.serverEpoch === serverEpoch),
    );
    for (const task of cancelled) task.controller.abort(new Error("Workspace preparation cancelled"));

    const stopping = this.serialize(instanceId, () => this.stopInstance(instanceId, runtimeGeneration, serverEpoch));
    if (!cancelled.length) return stopping;

    // 只限制调用方等待取消的时间。未收尾的写操作仍占用队列和引用，禁止提前确认清场。
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (cancelled.some((task) => tasks?.has(task))) reject(new Error("Workspace cancellation timed out"));
      }, this.timeouts.cancelMs ?? 5_000);
    });
    return Promise.race([stopping, timeout]).finally(() => clearTimeout(timer));
  }

  private async stopInstance(instanceId: string, runtimeGeneration?: number, serverEpoch?: string): Promise<void> {
    const state = this.instances.get(instanceId);
    if (!state) return retryWorkspacePersistence();
    if (
      runtimeGeneration !== undefined &&
      (state.runtimeGeneration !== runtimeGeneration || state.serverEpoch !== serverEpoch)
    ) {
      throw new Error("Agent runtime fence mismatch; stop cannot be confirmed");
    }

    // 退出未确认时保留句柄和引用供重试，但不能重启或参与工作区自愈。
    state.stopping = true;
    if (state.lease) state.lease.running = false;
    // 先完成公共 ACP EOF 收尾，handler 不得抢先杀父进程而跳过派生进程清理。
    await state.dispatcher?.handleMessage({ type: "cancel_pending_permissions" });
    if (state.process) await stopAgentProcess(state.process);
    const handler = this.handlers.get(state.agentType);
    if (handler?.stopInstance) {
      await handler.stopInstance(state);
    }

    state.process = null;
    state.connection = null;
    state.dispatcher = null;

    this.instances.delete(instanceId);
    await state.lease?.release();
    console.log(`[instance-manager] stopped: ${instanceId}`);
  }

  /** 服务 epoch 切换时停止并遗忘全部旧 runtime，完成后才允许确认 clean-slate。 */
  async cleanSlate(): Promise<void> {
    const ids = new Set([...this.instances.keys(), ...this.pending.keys()]);
    await Promise.all([...ids].map((instanceId) => this.stop(instanceId)));
    await retryWorkspacePersistence();
  }

  getConnection(instanceId: string): acp.ClientSideConnection | null {
    return this.instances.get(instanceId)?.connection ?? null;
  }

  getDispatcher(instanceId: string): AcpDispatcher | null {
    return this.instances.get(instanceId)?.dispatcher ?? null;
  }

  hasInstance(instanceId: string): boolean {
    return this.instances.has(instanceId);
  }

  /** 返回当前 runtime fence，供所有 session/relay 输出绑定到所属世代。 */
  getRuntimeFence(instanceId: string): { runtimeGeneration: number; serverEpoch: string } | null {
    const state = this.instances.get(instanceId);
    return state ? { runtimeGeneration: state.runtimeGeneration, serverEpoch: state.serverEpoch } : null;
  }

  /** 更新实例对应的前端 relay sessionId，使 relaySend 回传时使用正确的会话标识 */
  setSessionId(instanceId: string, sessionId: string): void {
    const state = this.instances.get(instanceId);
    if (state) {
      state.sessionId = sessionId;
    }
  }

  /** 读取实例对应的前端 relay sessionId */
  getSessionId(instanceId: string): string | null {
    return this.instances.get(instanceId)?.sessionId ?? null;
  }

  private resolveWorkspace(launchSpec: AgentLaunchSpec): string {
    if (launchSpec.environmentId) {
      return join(this.workspaceRoot, launchSpec.organizationId, launchSpec.userId, launchSpec.environmentId);
    }
    return join(this.workspaceRoot, launchSpec.organizationId, launchSpec.userId);
  }
}
