interface SessionActivity {
  retiredGenerations: Set<string>;
  generation?: string;
  revision: number;
  dispatching: boolean;
  requestId?: string;
}

/** Peri 的自主 steer 执行没有 prompt Promise，必须根据已协商通知等待真实终态。 */
export class PeriSessionActivity {
  private readonly sessions = new Map<string, SessionActivity>();
  private readonly backgrounds = new Map<string, { revision: number; tasks: Set<string> }>();
  private readonly changed = new Set<() => void>();

  /** 同步接收原始通知，不依赖前端是否订阅该会话。 */
  observe(method: string, params: Record<string, unknown>): void {
    const sessionId = params.sessionId;
    if (typeof sessionId !== "string") return;
    if (method === "peri/unstable_event") {
      this.observeBackground(sessionId, params);
      return;
    }
    if (method === "peri/agent_event_done") {
      const current = this.sessions.get(sessionId);
      if (current && typeof params.requestId === "string" && params.requestId === current.requestId) {
        current.requestId = undefined;
        current.dispatching = false;
        this.notify();
      }
      return;
    }
    if (method !== "peri/agent_event" || typeof params.event_json !== "string") return;
    let event: { type?: string; value?: Record<string, unknown> };
    try {
      event = JSON.parse(params.event_json);
    } catch {
      console.warn("[acp-link] Invalid Peri activity event JSON");
      return;
    }
    if (event?.type === "user_input_queue_changed") this.observeSnapshot(sessionId, event.value?.snapshot);
    if (event?.type === "user_input_run_started" && typeof event.value?.request_id === "string") {
      const current = this.sessions.get(sessionId) ?? {
        revision: -1,
        dispatching: false,
        retiredGenerations: new Set<string>(),
      };
      if (typeof event.value.generation === "string" && current.retiredGenerations.has(event.value.generation)) return;
      if (typeof event.value.generation === "string" && current.generation !== event.value.generation) {
        if (current.generation) current.retiredGenerations.add(current.generation);
        current.generation = event.value.generation;
        current.revision = -1;
      }
      current.requestId = event.value.request_id;
      current.dispatching = false;
      this.sessions.set(sessionId, current);
      this.notify();
    }
  }

  /** RPC 回执也可先于 run_started 到达；按代际、版本合并，避免这个空窗提前关闭会话。 */
  observeSnapshot(sessionId: string, snapshot: unknown): void {
    if (typeof snapshot !== "object" || snapshot === null) return;
    const value = snapshot as Record<string, unknown>;
    if (typeof value.generation !== "string" || typeof value.revision !== "number" || !Array.isArray(value.items))
      return;
    const previous = this.sessions.get(sessionId);
    if (previous?.retiredGenerations.has(value.generation)) return;
    if (previous?.generation === value.generation && previous.revision > value.revision) return;
    const retiredGenerations = previous?.retiredGenerations ?? new Set<string>();
    if (previous?.generation && previous.generation !== value.generation) retiredGenerations.add(previous.generation);
    this.sessions.set(sessionId, {
      retiredGenerations,
      generation: value.generation,
      revision: value.revision,
      requestId:
        typeof (value.activeRequestId ?? value.active_request_id) === "string"
          ? String(value.activeRequestId ?? value.active_request_id)
          : previous?.generation === value.generation
            ? previous.requestId
            : undefined,
      dispatching: value.items.some(
        (item: unknown) => typeof item === "object" && item !== null && "state" in item && item.state === "dispatching",
      ),
    });
    this.notify();
  }

  /** 当前会话的模型执行与已准入执行都结束后才可拆除 attachment。 */
  async waitForIdle(sessionId: string, includeBackground = true): Promise<void> {
    while (this.isActive(sessionId) && (includeBackground || this.isTurnActive(sessionId))) {
      await new Promise<void>((resolve) => this.changed.add(resolve));
    }
  }

  /** 控制操作可在自主 steer 活动期间立即投递，取消也不需要进入生命周期队列。 */
  isActive(sessionId: string): boolean {
    return this.isTurnActive(sessionId) || this.hasBackgroundTasks(sessionId);
  }

  /** 长驻任务可能需要原会话继续控制；切换必须明确拒绝，不能占住队列无限等待。 */
  hasBackgroundTasks(sessionId: string): boolean {
    return Boolean(this.backgrounds.get(sessionId)?.tasks.size);
  }

  /** 自驱 turn 与后台任务分别判断，避免把长期任务当成必须等待的模型回复。 */
  isTurnActive(sessionId: string): boolean {
    const current = this.sessions.get(sessionId);
    return Boolean(current?.dispatching || current?.requestId);
  }

  /** 连接关闭或会话删除解除等待；调用方随后再次校验物理连接。 */
  clear(sessionId?: string): void {
    if (sessionId) {
      this.sessions.delete(sessionId);
      this.backgrounds.delete(sessionId);
    } else {
      this.sessions.clear();
      this.backgrounds.clear();
    }
    this.notify();
  }

  private notify(): void {
    for (const resolve of this.changed) resolve();
    this.changed.clear();
  }

  private observeBackground(sessionId: string, params: Record<string, unknown>): void {
    const data = params.data;
    if (typeof data !== "object" || data === null || typeof params.event !== "string") return;
    const value = data as Record<string, unknown>;
    if (typeof value.revision !== "number" || value.source === "historical") return;
    const current = this.backgrounds.get(sessionId) ?? { revision: -1, tasks: new Set<string>() };
    if (value.revision <= current.revision) return;
    const running = (status: unknown) => status === "running" || status === "pending" || status === "cancelling";
    if (params.event === "bg-task-snapshot" && Array.isArray(value.tasks)) {
      current.tasks.clear();
      for (const task of value.tasks as Array<{ task_id?: unknown; status?: unknown }>) {
        if (task && typeof task.task_id === "string" && running(task.status)) current.tasks.add(task.task_id);
      }
    } else if (typeof value.task_id === "string") {
      if (params.event === "bg-task-started" || (params.event === "bg-task-updated" && running(value.status))) {
        current.tasks.add(value.task_id);
      } else if (["bg-task-completed", "bg-task-cancelled", "bg-task-updated"].includes(params.event)) {
        current.tasks.delete(value.task_id);
      } else return;
    } else return;
    current.revision = value.revision;
    this.backgrounds.set(sessionId, current);
    this.notify();
  }
}
