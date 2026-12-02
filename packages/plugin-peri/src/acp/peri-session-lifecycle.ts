import type * as acp from "@agentclientprotocol/sdk";
import type { SessionOperationOptions, SessionOperationState } from "acp-link/session-operations";
import type { PeriSessionActivity } from "./peri-session-activity";

type SessionConnectionState = SessionOperationState & { sessionActivity?: PeriSessionActivity };
type PromptOperationOptions = SessionOperationOptions;

interface PendingPrompt {
  active: boolean;
  cancelled: boolean;
  cancel: () => void;
}

/** 按物理连接保护完整 turn；关闭 attachment 不得中断其他调用方的有效回复。 */
export class PeriSessionLifecycle {
  private connection: acp.ClientSideConnection | null = null;
  private attachedSessionId: string | null = null;
  private pending: Promise<void> = Promise.resolve();
  private readonly directories = new Map<string, string>();
  private readonly prompts = new Map<string, Set<PendingPrompt>>();
  private readonly controls = new Set<Promise<unknown>>();

  constructor(private readonly readState: () => SessionConnectionState) {}

  /** 新建使用 null；队首重新检查调用方，防止断线请求关闭其他客户端的 attachment。 */
  run<T>(
    targetSessionId: string | null,
    operation: (connection: acp.ClientSideConnection) => Promise<T>,
    options?: SessionOperationOptions,
  ): Promise<T> {
    if (targetSessionId !== null && (typeof targetSessionId !== "string" || targetSessionId.length === 0)) {
      return Promise.reject(new Error("Invalid sessionId"));
    }
    return this.enqueue(async (connection) => {
      options?.assertCurrent?.();
      await this.closeOtherSession(connection, targetSessionId, options?.assertCurrent);
      this.assertConnection(connection);
      options?.assertCurrent?.();
      const value = await operation(connection);
      this.assertConnection(connection);
      const sessionId =
        targetSessionId ??
        (typeof value === "object" && value !== null && "sessionId" in value && typeof value.sessionId === "string"
          ? value.sessionId
          : null);
      this.attachedSessionId = sessionId;
      if (sessionId && options) this.directories.set(sessionId, options.cwd);
      return value;
    });
  }

  /** 支持 close 的连接以完整 prompt 为串行边界；恢复时不回放历史，避免重复消息。 */
  prompt(
    sessionId: string,
    operation: (connection: acp.ClientSideConnection) => Promise<acp.PromptResponse>,
    options: PromptOperationOptions,
  ): Promise<acp.PromptResponse> {
    if (!this.readState().agentCapabilities?.sessionCapabilities?.close) {
      const connection = this.readState().connection;
      if (!connection) return Promise.reject(new Error("Not connected to agent"));
      options.assertCurrent?.();
      return operation(connection);
    }
    let cancel!: () => void;
    const cancelled = new Promise<acp.PromptResponse>((resolve) => {
      cancel = () => resolve({ stopReason: "cancelled" });
    });
    const task: PendingPrompt = { active: false, cancelled: false, cancel };
    const tasks = this.prompts.get(sessionId) ?? new Set<PendingPrompt>();
    tasks.add(task);
    this.prompts.set(sessionId, tasks);
    const result = this.enqueue(async (connection) => {
      if (task.cancelled) return { stopReason: "cancelled" } as acp.PromptResponse;
      options.assertCurrent?.();
      await this.prepareSession(connection, sessionId, options, () => task.cancelled);
      if (task.cancelled) return { stopReason: "cancelled" } as acp.PromptResponse;
      options.assertCurrent?.();
      task.active = true;
      try {
        return await operation(connection);
      } finally {
        // 插话不能排到 turn 之后；但切换必须等已投递的控制调用收口，避免关闭其目标。
        while (this.controls.size > 0) await Promise.allSettled([...this.controls]);
      }
    });
    const completed = result.finally(() => {
      tasks.delete(task);
      if (tasks.size === 0 && this.prompts.get(sessionId) === tasks) this.prompts.delete(sessionId);
    });
    return Promise.race([completed, cancelled]);
  }

  /** 控制操作恢复自己的会话；活动 turn 的同会话插话直接投递，避免等待回复形成死锁。 */
  withSession<T>(
    sessionId: string,
    operation: (connection: acp.ClientSideConnection) => Promise<T>,
    options: PromptOperationOptions,
  ): Promise<T> {
    const state = this.readState();
    const connection = state.connection;
    if (!connection) return Promise.reject(new Error("Not connected to agent"));
    options.assertCurrent?.();
    const execute = async (target: acp.ClientSideConnection) => {
      const result = await operation(target);
      this.assertConnection(target);
      if (typeof result === "object" && result !== null) {
        this.readState().sessionActivity?.observeSnapshot(sessionId, "snapshot" in result ? result.snapshot : result);
      }
      return result;
    };
    if (!state.agentCapabilities?.sessionCapabilities?.close) return execute(connection);
    if (
      this.attachedSessionId === sessionId &&
      ([...(this.prompts.get(sessionId) ?? [])].some((task) => task.active) ||
        state.sessionActivity?.isActive(sessionId))
    ) {
      const result = Promise.resolve().then(() => {
        this.assertConnection(connection);
        options.assertCurrent?.();
        return execute(connection);
      });
      const tracked = result.finally(() => this.controls.delete(tracked));
      this.controls.add(tracked);
      return tracked;
    }
    return this.enqueue(async (queuedConnection) => {
      options.assertCurrent?.();
      await this.prepareSession(queuedConnection, sessionId, options);
      this.assertConnection(queuedConnection);
      options.assertCurrent?.();
      return execute(queuedConnection);
    });
  }

  /** 排队取消就地收口，不向 Agent 发送会干扰当前 turn 或权限等待的 cancel。 */
  cancelQueued(sessionId: string): boolean {
    const tasks = this.prompts.get(sessionId);
    if (!tasks) return false;
    let hasActive = false;
    for (const task of tasks) {
      if (task.active) hasActive = true;
      else {
        task.cancelled = true;
        task.cancel();
      }
    }
    return !hasActive;
  }

  /** 删除历史会话时释放连接内保存的工作目录。 */
  forget(sessionId: string): void {
    this.readState().sessionActivity?.clear(sessionId);
    this.directories.delete(sessionId);
    if (this.attachedSessionId === sessionId) this.attachedSessionId = null;
  }

  private assertConnection(connection: acp.ClientSideConnection): void {
    if (this.readState().connection !== connection)
      throw new Error("Agent connection changed during session operation");
  }

  private async prepareSession(
    connection: acp.ClientSideConnection,
    sessionId: string,
    options: PromptOperationOptions,
    cancelled: () => boolean = () => false,
  ): Promise<void> {
    if (this.attachedSessionId === sessionId) return;
    if (!this.readState().agentCapabilities?.sessionCapabilities?.resume) {
      throw new Error("Resuming detached sessions is not supported by this agent");
    }
    await this.closeOtherSession(connection, sessionId, () => {
      options.assertCurrent?.();
      if (cancelled()) throw new Error("Prompt cancelled before execution");
    });
    this.assertConnection(connection);
    if (cancelled()) return;
    options.assertCurrent?.();
    options.beforeResume?.();
    const resumed = await connection.resumeSession({ sessionId, cwd: this.directories.get(sessionId) ?? options.cwd });
    this.assertConnection(connection);
    this.attachedSessionId = sessionId;
    options.onResume?.(resumed);
  }

  private enqueue<T>(operation: (connection: acp.ClientSideConnection) => Promise<T>): Promise<T> {
    const expectedConnection = this.readState().connection;
    const result = this.pending.then(async () => {
      if (!expectedConnection) throw new Error("Not connected to agent");
      this.assertConnection(expectedConnection);
      if (this.connection !== expectedConnection) {
        this.connection = expectedConnection;
        this.attachedSessionId = this.readState().sessionId ?? null;
        this.directories.clear();
      }
      return operation(expectedConnection);
    });
    // 错误交给原调用方，队列仍释放以允许重试；旧请求不得迁移到替换后的进程执行。
    this.pending = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private async closeOtherSession(
    connection: acp.ClientSideConnection,
    targetSessionId: string | null,
    assertCurrent?: () => void,
  ): Promise<void> {
    const activity = this.readState().sessionActivity;
    if (this.attachedSessionId) {
      do {
        await activity?.waitForIdle(this.attachedSessionId, false);
        while (this.controls.size > 0) await Promise.allSettled([...this.controls]);
        if (targetSessionId !== this.attachedSessionId && activity?.hasBackgroundTasks(this.attachedSessionId)) {
          throw new Error("Session is busy with background tasks; finish or stop them before switching sessions");
        }
      } while (activity?.isTurnActive(this.attachedSessionId));
    }
    this.assertConnection(connection);
    assertCurrent?.();
    if (
      this.readState().agentCapabilities?.sessionCapabilities?.close &&
      this.attachedSessionId &&
      this.attachedSessionId !== targetSessionId
    ) {
      await connection.extMethod("session/close", { sessionId: this.attachedSessionId });
      activity?.clear(this.attachedSessionId);
      this.attachedSessionId = null;
    }
  }
}
