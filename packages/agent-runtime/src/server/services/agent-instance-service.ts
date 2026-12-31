import { AppError } from "@fenix/platform-sdk";
import { SERVER_EPOCH } from "@fenix/remote-runtime";
import { sandboxExecutionHandler } from "@fenix/resource-sandbox/server";
import { markAgentExecutionIdleReclaimable, releaseAgentExecutions } from "../../services/agent-execution-admission";
import { releaseAgentSessionTurns } from "../../services/agent-session-admission";
import { apiChatSessions } from "../../services/api-chat-session-registry";
import { globalInstanceRegistry } from "../../services/instance-registry";
import { createAgentInstanceUid, isAgentInstanceUid } from "../instance/agent-instance-id";
import type { AgentInstanceRecord, IAgentInstanceRepo, InstanceCreationSource } from "../repositories/agent-instance";
import { agentInstanceRepo } from "../repositories/agent-instance";
import { AgentInstanceRuntimeCoordinator } from "./agent-instance-runtime-coordinator";
import type {
  RuntimeActivation,
  RuntimeAdapter,
  RuntimeRecoveryContext,
  RuntimeSnapshot,
  RuntimeStopMode,
} from "./agent-instance-runtime-types";
import { getBoundCoreRuntime as getCoreRuntime } from "./core-runtime-port";
import { isTemporaryEnvironment } from "./temporary-environment-lifecycle";
import { temporaryEnvironmentLifecycle } from "./temporary-environment-state";

export type AutomaticInstanceSelection = "chat" | "api" | "workflow";

/** 沙盒恢复只接收可信实例归属与当前意图，不拥有 Instance 生命周期。 */
export type DisconnectedRuntimeRecovery = (
  input: RuntimeRecoveryContext & {
    ownerUserId: string;
    signal?: AbortSignal;
  },
) => Promise<void>;

/** 持久实例协调器所需的编排操作，由运行时装配层绑定以避免 service 反向依赖编排实现。 */
export interface AgentInstanceRuntimeOperations {
  spawnInstance(
    environmentId: string,
    userId: string,
    source: "interactive" | "scheduled",
    options: { instanceUid: string; runtimeGeneration: number; serverEpoch: string; signal?: AbortSignal },
  ): Promise<unknown>;
  stopInstance(instanceUid: string, mode: "strict"): Promise<unknown>;
  hasActiveInstance(instanceUid: string): boolean;
}

let runtimeOperations: AgentInstanceRuntimeOperations | null = null;

/** 绑定持久实例生命周期的编排操作；未绑定时启动/停止会以明确错误失败。 */
export function bindAgentInstanceRuntimeOperations(operations: AgentInstanceRuntimeOperations): void {
  runtimeOperations = operations;
}

/** 测试后解绑实例编排操作，避免模块级装配状态泄漏。 */
export function resetAgentInstanceRuntimeOperations(): void {
  runtimeOperations = null;
}

/** 获取已装配的实例编排操作；遗漏宿主装配时显式失败。 */
export function getAgentInstanceRuntimeOperations(): AgentInstanceRuntimeOperations {
  if (!runtimeOperations) throw new Error("Agent instance runtime operations are not bound");
  return runtimeOperations;
}

const SELECTION: Record<
  AutomaticInstanceSelection,
  { source: InstanceCreationSource; name: string; isDefault: boolean }
> = {
  chat: { source: "user", name: "default", isDefault: true },
  api: { source: "api", name: "api", isDefault: false },
  workflow: { source: "workflow", name: "workflow", isDefault: false },
};

const runtimeAdapter: RuntimeAdapter = {
  getEngineType(instanceUid) {
    return getCoreRuntime().getInstance(instanceUid)?.engineType;
  },
  onStopped(instanceUid, stop) {
    releaseAgentExecutions(instanceUid);
    releaseAgentSessionTurns(instanceUid);
    // v1 会话句柄只在显式 stop/delete 时失效；restart 与空闲回收保留句柄，续聊经
    // session/load 在重建的 runtime 上接回存档（validate 容忍代次变化）。
    if (stop.manual || stop.deleting) apiChatSessions.invalidateInstance(instanceUid);
  },
  async start(instance, generation, signal) {
    signal.throwIfAborted();
    const source = instance.creationSource === "workflow" ? "scheduled" : "interactive";
    await getAgentInstanceRuntimeOperations().spawnInstance(instance.environmentId, instance.ownerUserId, source, {
      instanceUid: instance.id,
      runtimeGeneration: generation,
      serverEpoch: SERVER_EPOCH,
      signal,
    });
    // Background lifetime belongs to the persistent instance, including starts whose waiters cancelled.
    if (instance.creationSource === "api" || instance.creationSource === "workflow") {
      markAgentExecutionIdleReclaimable(instance.id);
    }
  },
  getRuntimeGeneration(instanceUid) {
    return getCoreRuntime().getInstance(instanceUid)?.runtimeGeneration;
  },
  isRuntimeReady(instanceUid, generation) {
    const current = getCoreRuntime().getInstance(instanceUid);
    return (
      current?.status === "running" &&
      current.serverEpoch === SERVER_EPOCH &&
      current.runtimeGeneration !== undefined &&
      (generation === undefined || current.runtimeGeneration === generation)
    );
  },
  hasActiveRuntime(instanceUid) {
    const coreInstance = getCoreRuntime().getInstance(instanceUid);
    return (
      (coreInstance !== null && coreInstance.status !== "stopped") ||
      getAgentInstanceRuntimeOperations().hasActiveInstance(instanceUid)
    );
  },
  async stopActiveRuntime(instanceUid, signal) {
    signal.throwIfAborted();
    await getAgentInstanceRuntimeOperations().stopInstance(instanceUid, "strict");
  },
  async stop(instanceUid, generation, signal) {
    signal.throwIfAborted();
    const current = getCoreRuntime().getInstance(instanceUid);
    if (!current) {
      if (getAgentInstanceRuntimeOperations().hasActiveInstance(instanceUid)) {
        throw new Error("Agent runtime entry is missing; stop cannot be confirmed");
      }
      if (globalInstanceRegistry.has(instanceUid)) {
        await getAgentInstanceRuntimeOperations().stopInstance(instanceUid, "strict");
      }
      return;
    }
    if (current.status === "stopped") return;
    if (current.runtimeGeneration !== generation || current.serverEpoch !== SERVER_EPOCH) {
      throw new Error("Agent runtime fence mismatch; stop cannot be confirmed");
    }
    await getAgentInstanceRuntimeOperations().stopInstance(instanceUid, "strict");
  },
};

/** 持久 Agent Instance 的领域服务。 */
export class AgentInstanceService {
  constructor(
    private readonly repository: IAgentInstanceRepo,
    private readonly coordinator: AgentInstanceRuntimeCoordinator,
    private readonly recoverDisconnectedRuntime?: DisconnectedRuntimeRecovery,
  ) {}

  findOrCreateDefaultInstance(environmentId: string, ownerUserId: string): Promise<AgentInstanceRecord> {
    if (isTemporaryEnvironment(environmentId)) throw this.#notFound();
    return this.#findOrCreate(environmentId, ownerUserId, "chat");
  }

  findOrCreateApiInstance(environmentId: string, ownerUserId: string): Promise<AgentInstanceRecord> {
    return this.#findOrCreate(environmentId, ownerUserId, "api");
  }

  findOrCreateWorkflowInstance(environmentId: string, ownerUserId: string): Promise<AgentInstanceRecord> {
    return this.#findOrCreate(environmentId, ownerUserId, "workflow");
  }

  findOrCreateWorkflowInstanceWithStatus(
    environmentId: string,
    ownerUserId: string,
  ): Promise<{ instance: AgentInstanceRecord; created: boolean }> {
    return this.#findOrCreateWithStatus(environmentId, ownerUserId, "workflow");
  }

  async createUserInstance(input: {
    environmentId: string;
    ownerUserId: string;
    actorUserId: string;
    name: string;
  }): Promise<AgentInstanceRecord> {
    if (isTemporaryEnvironment(input.environmentId)) throw this.#notFound();
    await temporaryEnvironmentLifecycle.assertAvailable(input.environmentId);
    const name = input.name.trim();
    if (!name || name.length > 100 || name === "default") {
      throw new AppError("Invalid Agent Instance name", "INSTANCE_NAME_INVALID", 400);
    }
    return this.repository.insert({
      id: createAgentInstanceUid(),
      environmentId: input.environmentId,
      ownerUserId: input.ownerUserId,
      creationSource: "user",
      name,
      isDefault: false,
      createdByUserId: input.actorUserId,
    });
  }

  async getOwnedInstance(instanceUid: string, ownerUserId: string): Promise<AgentInstanceRecord> {
    if (!isAgentInstanceUid(instanceUid)) throw this.#notFound();
    const instance = await this.repository.findOwnedById(instanceUid, ownerUserId);
    if (!instance) throw this.#notFound();
    return instance;
  }

  async resolveInstanceForOperation(input: {
    environmentId: string;
    ownerUserId: string;
    requestedInstanceUid?: string;
    automaticSelection: AutomaticInstanceSelection;
  }): Promise<AgentInstanceRecord> {
    if (!input.requestedInstanceUid && isTemporaryEnvironment(input.environmentId)) throw this.#notFound();
    if (input.requestedInstanceUid) {
      const instance = await this.getOwnedInstance(input.requestedInstanceUid, input.ownerUserId);
      if (instance.environmentId !== input.environmentId) throw this.#notFound();
      return instance;
    }
    return this.#findOrCreate(input.environmentId, input.ownerUserId, input.automaticSelection);
  }

  getRuntimeSnapshot(instanceUid: string): RuntimeSnapshot {
    return this.coordinator.snapshot(instanceUid);
  }

  /** 供到期回收持久确认使用，不以默认 stopped 冒充旧进程退出。 */
  hasConfirmedRuntimeStop(instanceUid: string): boolean {
    return this.coordinator.hasConfirmedStop(instanceUid);
  }

  handleRuntimeDeath(instanceUid: string, generation: number): void {
    this.coordinator.handleRuntimeDeath(instanceUid, generation);
  }

  handleRuntimeDisconnect(instanceUid: string, generation: number, machineId: string): void {
    this.coordinator.handleRuntimeDisconnect(instanceUid, generation, machineId);
  }

  /** 机器确认 clean slate 后解除该机器断连造成的 unknown;返回被复位的实例 uid。 */
  handleMachineCleanSlate(machineId: string): string[] {
    return this.coordinator.handleMachineCleanSlate(machineId);
  }

  /** 平台确认终止机器 runtime（沙盒销毁/机器退役）后复位相关条目;返回被复位的实例 uid。 */
  handleRuntimeTerminated(input: { machineId?: string; instanceUids?: readonly string[] }): string[] {
    return this.coordinator.handleRuntimeTerminated(input);
  }

  shutdownRuntimes(): Promise<void> {
    return this.coordinator.shutdown();
  }

  /** 确保实例就绪；仅经过授权的主动进入可使用 explicit 解除停止意图。 */
  async ensureInstanceRuntime(
    instance: AgentInstanceRecord,
    signal?: AbortSignal,
    activation: RuntimeActivation = "automatic",
  ): Promise<void> {
    return temporaryEnvironmentLifecycle.admit(instance.environmentId, async (expirySignal) => {
      signal = signal ? AbortSignal.any([signal, expirySignal]) : expirySignal;
      if (this.recoverDisconnectedRuntime) {
        const recovery = await this.coordinator.getDisconnectedRecovery(instance.id, signal);
        if (recovery?.isCurrent()) {
          await this.recoverDisconnectedRuntime({ ...recovery, ownerUserId: instance.ownerUserId, signal });
        }
      }
      signal.throwIfAborted();
      if (activation === "explicit") await this.coordinator.startRuntime(instance, signal);
      else await this.coordinator.ensureRuntime(instance, signal);
    });
  }

  /** 自动回收保留实例持久身份，后续任务可重新启动。 */
  async reclaimInstanceRuntime(instance: AgentInstanceRecord): Promise<void> {
    await this.coordinator.reclaimRuntime(instance);
  }

  async stopInstanceRuntime(instance: AgentInstanceRecord, mode: RuntimeStopMode = "strict"): Promise<void> {
    await this.coordinator.stopRuntime(instance, mode);
  }

  async restartInstanceRuntime(instance: AgentInstanceRecord): Promise<void> {
    await temporaryEnvironmentLifecycle.admit(instance.environmentId, async (signal) => {
      signal.throwIfAborted();
      await this.coordinator.restartRuntime(instance, signal);
    });
  }

  /** 重启指定 Environment 下当前运行中或启动中的持久 Instance，与实例列表 Restart 按钮的目标判定一致。 */
  async restartActiveInstancesForEnvironments(environmentIds: string[]): Promise<string[]> {
    const instances = (
      await Promise.all(
        [...new Set(environmentIds)]
          .filter((id) => !isTemporaryEnvironment(id))
          .map((environmentId) => this.repository.listByEnvironment(environmentId)),
      )
    ).flat();
    const activeInstances = instances.filter((instance) => {
      const state = this.coordinator.snapshot(instance.id).state;
      return state === "running" || state === "starting";
    });
    await Promise.all(activeInstances.map((instance) => this.restartInstanceRuntime(instance)));
    return activeInstances.map((instance) => instance.id);
  }

  async deleteInstance(instance: AgentInstanceRecord): Promise<void> {
    if (instance.isDefault)
      throw new AppError("Default Agent Instance cannot be deleted", "DEFAULT_INSTANCE_DELETE_DENIED", 409);
    await this.coordinator.deleteRuntime(instance);
    const deleteOperationId = this.coordinator.snapshot(instance.id).operationId;
    try {
      const deleted = await this.repository.deleteById(instance.id);
      if (!deleted) throw this.#notFound();
    } catch (error) {
      this.coordinator.recoverDelete(instance.id, deleteOperationId);
      throw error;
    }
  }

  async listInstances(
    ownerUserId: string,
    environmentId?: string,
  ): Promise<Array<AgentInstanceRecord & { runtime: RuntimeSnapshot }>> {
    const instances = await this.repository.listByOwner(ownerUserId, environmentId);
    return instances
      .filter((instance) => environmentId !== undefined || !isTemporaryEnvironment(instance.environmentId))
      .map((instance) => ({ ...instance, runtime: this.coordinator.snapshot(instance.id) }));
  }

  async #findOrCreateWithStatus(
    environmentId: string,
    ownerUserId: string,
    selection: AutomaticInstanceSelection,
  ): Promise<{ instance: AgentInstanceRecord; created: boolean }> {
    if (!ownerUserId) throw new AppError("Agent Instance owner is required", "INSTANCE_OWNER_REQUIRED", 400);
    const key = SELECTION[selection];
    const existing = await this.repository.findByCreationKey(environmentId, ownerUserId, key.source, key.name);
    if (existing) return { instance: existing, created: false };
    const instance = await this.repository.findOrCreateByCreationKey({
      id: createAgentInstanceUid(),
      environmentId,
      ownerUserId,
      creationSource: key.source,
      name: key.name,
      isDefault: key.isDefault,
      createdByUserId: ownerUserId,
    });
    return { instance, created: true };
  }

  async #findOrCreate(
    environmentId: string,
    ownerUserId: string,
    selection: AutomaticInstanceSelection,
  ): Promise<AgentInstanceRecord> {
    if (!ownerUserId) throw new AppError("Agent Instance owner is required", "INSTANCE_OWNER_REQUIRED", 400);
    const key = SELECTION[selection];
    return this.repository.findOrCreateByCreationKey({
      id: createAgentInstanceUid(),
      environmentId,
      ownerUserId,
      creationSource: key.source,
      name: key.name,
      isDefault: key.isDefault,
      createdByUserId: ownerUserId,
    });
  }

  #notFound(): AppError {
    return new AppError("Agent Instance not found", "INSTANCE_NOT_FOUND", 404);
  }
}

export const agentInstanceRuntimeCoordinator = new AgentInstanceRuntimeCoordinator(runtimeAdapter);
export const agentInstanceService = new AgentInstanceService(
  agentInstanceRepo,
  agentInstanceRuntimeCoordinator,
  (input) => sandboxExecutionHandler.recoverDisconnectedMachine(input),
);
