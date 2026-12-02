import { describe, expect, test } from "bun:test";
import type * as acp from "@agentclientprotocol/sdk";
import { createAcpSessionState } from "acp-link/acp-dispatcher";
import { PeriSessionActivity } from "../acp/peri-session-activity";
import { PeriSessionLifecycle } from "../acp/peri-session-lifecycle";

/** 按 Peri 原始 type/value envelope 发送通知，避免只测试内部快照方法。 */
function notify(activity: PeriSessionActivity, type: string, value: Record<string, unknown>): void {
  activity.observe("peri/agent_event", { sessionId: "ses-1", event_json: JSON.stringify({ type, value }) });
}

/** 后台任务使用独立的 unstable_event envelope，不经过 agent_event JSON。 */
function background(activity: PeriSessionActivity, event: string, data: Record<string, unknown>): void {
  activity.observe("peri/unstable_event", { sessionId: "ses-1", event, data });
}

/** 显式控制异步操作完成，避免根据墙钟耗时推断活动状态。 */
function createGate(): { ready: Promise<void>; release(): void } {
  let release = () => {};
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

/** 等待真实生命周期跨过微任务边界，超时保留失败阶段。 */
async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("自主会话生命周期等待超时");
    await Bun.sleep(1);
  }
}

/** 模拟单 attachment Agent；切换前关闭必须保持当前控制操作的目标有效。 */
function createHarness() {
  const activity = new PeriSessionActivity();
  let attached: string | null = null;
  let sequence = 0;
  const connection = {
    async newSession() {
      if (attached) throw new Error("close required");
      attached = `ses-${++sequence}`;
      return { sessionId: attached, configOptions: [] };
    },
    async resumeSession(params: acp.ResumeSessionRequest) {
      if (attached && attached !== params.sessionId) throw new Error("close required");
      attached = params.sessionId;
      return { configOptions: [] };
    },
    async extMethod(method: string, params: { sessionId: string }) {
      if (attached !== params.sessionId) throw new Error("session not attached");
      if (method !== "session/close") throw new Error(`Unexpected method: ${method}`);
      attached = null;
      return {};
    },
    async setSessionMode(params: acp.SetSessionModeRequest) {
      if (attached !== params.sessionId) throw new Error("session not attached");
      return {};
    },
  } as unknown as acp.ClientSideConnection;
  const state = { ...createAcpSessionState(), sessionActivity: activity };
  state.connection = connection;
  state.agentCapabilities = { sessionCapabilities: { close: {}, resume: {} } };
  const lifecycle = new PeriSessionLifecycle(() => state);
  return {
    activity,
    state,
    lifecycle,
    create: () => lifecycle.run(null, (agent) => agent.newSession({ cwd: "/workspace", mcpServers: [] })),
  };
}

describe("Peri 自主 steer 的物理连接活动状态", () => {
  // enqueue 回执前的原生快照同样证明执行已准入，不能在 run_started 到达前关闭会话。
  test("真实嵌套 queue_changed 快照保护待启动执行直到匹配 done", async () => {
    const h = createHarness();
    await h.create();
    notify(h.activity, "user_input_queue_changed", {
      snapshot: { generation: "generation-1", revision: 1, items: [{ input_id: "input-1", state: "dispatching" }] },
    });
    expect(h.activity.isActive("ses-1")).toBe(true);
    let switched = false;
    const next = h.create().then((result) => {
      switched = true;
      return result;
    });
    await Bun.sleep(0);
    expect(switched).toBe(false);
    notify(h.activity, "user_input_run_started", { generation: "generation-1", request_id: "run-1" });
    h.activity.observe("peri/agent_event_done", { sessionId: "ses-1", requestId: "run-old", stopReason: "end_turn" });
    await Bun.sleep(0);
    expect(switched).toBe(false);
    h.activity.observe("peri/agent_event_done", { sessionId: "ses-1", requestId: "run-1", stopReason: "end_turn" });
    expect((await next).sessionId).toBe("ses-2");
  });

  // RPC 快照可能先于 started 通知到达，activeRequestId 不能被误认为空闲。
  test.each(["activeRequestId", "active_request_id"])("快照的 %s 在没有 started 通知时仍保护执行", (key) => {
    const activity = new PeriSessionActivity();
    activity.observeSnapshot("ses-1", { generation: "generation-1", revision: 3, [key]: "run-1", items: [] });
    expect(activity.isActive("ses-1")).toBe(true);
    activity.observe("peri/agent_event_done", { sessionId: "ses-1", requestId: "run-1", stopReason: "end_turn" });
    expect(activity.isActive("ses-1")).toBe(false);
  });

  // 无归属的旧终态不能证明当前已知 request_id 的自主执行结束。
  test("不相关或缺少 requestId 的 done 不释放当前执行", () => {
    const activity = new PeriSessionActivity();
    notify(activity, "user_input_run_started", { generation: "generation-1", request_id: "run-current" });
    activity.observe("peri/agent_event_done", { sessionId: "ses-1", requestId: "run-old", stopReason: "end_turn" });
    expect(activity.isActive("ses-1")).toBe(true);
    activity.observe("peri/agent_event_done", { sessionId: "ses-1", stopReason: "end_turn" });
    expect(activity.isActive("ses-1")).toBe(true);
    activity.observe("peri/agent_event_done", { sessionId: "ses-1", requestId: "run-current", stopReason: "end_turn" });
    expect(activity.isActive("ses-1")).toBe(false);
  });

  // 切换代际后旧通知可能迟到，旧 started/done 不得覆盖新执行归属。
  test("忽略已被新代际取代的 started 与快照", () => {
    const activity = new PeriSessionActivity();
    activity.observeSnapshot("ses-1", { generation: "generation-old", revision: 10, items: [] });
    activity.observeSnapshot("ses-1", {
      generation: "generation-new",
      revision: 1,
      activeRequestId: "run-new",
      items: [],
    });
    notify(activity, "user_input_run_started", { generation: "generation-old", request_id: "run-old" });
    activity.observeSnapshot("ses-1", { generation: "generation-old", revision: 11, items: [] });
    activity.observe("peri/agent_event_done", { sessionId: "ses-1", requestId: "run-old", stopReason: "end_turn" });
    expect(activity.isActive("ses-1")).toBe(true);
    activity.observe("peri/agent_event_done", { sessionId: "ses-1", requestId: "run-new", stopReason: "end_turn" });
    expect(activity.isActive("ses-1")).toBe(false);
  });

  // 低 revision 的空快照不能撤销新版本已经确认的 dispatching。
  test("拒绝同代际的旧 revision 快照", () => {
    const activity = new PeriSessionActivity();
    activity.observeSnapshot("ses-1", {
      generation: "generation-1",
      revision: 3,
      items: [{ inputId: "input-1", state: "dispatching" }],
    });
    activity.observeSnapshot("ses-1", { generation: "generation-1", revision: 2, items: [] });
    expect(activity.isActive("ses-1")).toBe(true);
    activity.clear("ses-1");
    expect(activity.isActive("ses-1")).toBe(false);
  });

  // 长驻后台任务必须明确阻止跨会话切换并释放队列，让原会话仍能请求终止任务。
  test("后台活动时切换返回 busy，原会话仍可控制与对话，终态后允许重试", async () => {
    const h = createHarness();
    await h.create();
    background(h.activity, "bg-task-started", { task_id: "background-1", kind: "agent", revision: 1 });
    const failure = await h.create().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure instanceof Error ? failure.message.toLowerCase() : "").toContain("background");
    await h.lifecycle.withSession("ses-1", (agent) => agent.setSessionMode({ sessionId: "ses-1", modeId: "bypass" }), {
      cwd: "/workspace",
    });
    expect(await h.lifecycle.prompt("ses-1", async () => ({ stopReason: "end_turn" }), { cwd: "/workspace" })).toEqual({
      stopReason: "end_turn",
    });
    h.activity.observe("peri/agent_event_done", { sessionId: "ses-1", stopReason: "cancelled" });
    expect(h.activity.isActive("ses-1")).toBe(true);
    background(h.activity, "bg-task-completed", { task_id: "background-1", success: true, revision: 2 });
    expect((await h.create()).sessionId).toBe("ses-2");
  });

  // 刷新恢复当前 attachment 不会终止后台任务，也不能因后台忙而阻塞原会话恢复。
  test("后台活动期间同会话恢复仍可完成且保留后台活动", async () => {
    const h = createHarness();
    await h.create();
    background(h.activity, "bg-task-started", { task_id: "background-1", kind: "agent", revision: 1 });
    expect(
      await h.lifecycle.run("ses-1", (agent) => agent.resumeSession({ sessionId: "ses-1", cwd: "/workspace" })),
    ).toEqual({ configOptions: [] });
    expect(h.activity.isActive("ses-1")).toBe(true);
    h.activity.clear();
  });

  // close 后同 ID 重新恢复拥有新的 TaskManager，旧 revision 不得遮蔽从一开始的新后台任务。
  test("关闭再恢复同会话后允许后台 revision 重新开始", async () => {
    const h = createHarness();
    await h.create();
    background(h.activity, "bg-task-completed", { task_id: "background-old", success: true, revision: 10 });
    await h.create();
    await h.lifecycle.run("ses-1", (agent) => agent.resumeSession({ sessionId: "ses-1", cwd: "/workspace" }));
    background(h.activity, "bg-task-started", { task_id: "background-new", kind: "agent", revision: 1 });
    expect(h.activity.isActive("ses-1")).toBe(true);
    h.activity.clear();
  });

  // 恢复快照中尚未收口的后台状态都属于真实活动，不能只识别 running。
  test.each(["running", "pending", "cancelling"])("后台快照的 %s 状态保持活动直到终态 delta", (status) => {
    const activity = new PeriSessionActivity();
    background(activity, "bg-task-snapshot", {
      source: "runtime",
      revision: 3,
      tasks: [{ task_id: "background-1", kind: "shell", status }],
    });
    expect(activity.isActive("ses-1")).toBe(true);
    background(activity, "bg-task-updated", { task_id: "background-1", status: "completed", revision: 4 });
    expect(activity.isActive("ses-1")).toBe(false);
  });

  // 历史投影与旧版本不能撤销当前后台活动，单任务终态也不能释放其他任务。
  test("后台快照和 delta 按 revision 合并且忽略历史投影", () => {
    const activity = new PeriSessionActivity();
    background(activity, "bg-task-started", { task_id: "background-1", kind: "agent", revision: 3 });
    background(activity, "bg-task-started", { task_id: "background-2", kind: "shell", revision: 4 });
    background(activity, "bg-task-snapshot", { source: "runtime", revision: 2, tasks: [] });
    background(activity, "bg-task-snapshot", { source: "historical", revision: 100, tasks: [] });
    background(activity, "bg-task-cancelled", { task_id: "background-1", revision: 5 });
    expect(activity.isActive("ses-1")).toBe(true);
    background(activity, "bg-task-completed", { task_id: "background-2", success: true, revision: 6 });
    expect(activity.isActive("ses-1")).toBe(false);
    background(activity, "bg-task-started", { task_id: "background-3", revision: 5 });
    expect(activity.isActive("ses-1")).toBe(false);
  });

  // steer 与后台任务各自持有活动证据，任一终态不能替另一个执行释放 attachment。
  test("后台与 steer 终态相互独立", () => {
    const activity = new PeriSessionActivity();
    notify(activity, "user_input_run_started", { generation: "generation-1", request_id: "run-1" });
    background(activity, "bg-task-started", { task_id: "background-1", kind: "agent", revision: 1 });
    background(activity, "bg-task-completed", { task_id: "background-1", success: true, revision: 2 });
    expect(activity.isActive("ses-1")).toBe(true);
    background(activity, "bg-task-started", { task_id: "background-2", kind: "shell", revision: 3 });
    activity.observe("peri/agent_event_done", { sessionId: "ses-1", requestId: "run-1", stopReason: "end_turn" });
    expect(activity.isActive("ses-1")).toBe(true);
    background(activity, "bg-task-cancelled", { task_id: "background-2", revision: 4 });
    expect(activity.isActive("ses-1")).toBe(false);
  });

  // 自主执行结束后仍须等待借出的短控制；该控制启动下一轮时必须重新检查活动状态。
  test("切换等待自主 steer 的控制回执及其新启动的执行", async () => {
    const h = createHarness();
    await h.create();
    notify(h.activity, "user_input_run_started", { generation: "generation-1", request_id: "run-1" });
    const gate = createGate();
    let controlStarted = false;
    let switched = false;
    const control = h.lifecycle.withSession(
      "ses-1",
      async (agent) => {
        controlStarted = true;
        await gate.ready;
        await agent.setSessionMode({ sessionId: "ses-1", modeId: "bypass" });
        notify(h.activity, "user_input_run_started", { generation: "generation-1", request_id: "run-2" });
      },
      { cwd: "/workspace" },
    );
    try {
      await until(() => controlStarted);
      const next = h.create().then((result) => {
        switched = true;
        return result;
      });
      h.activity.observe("peri/agent_event_done", { sessionId: "ses-1", requestId: "run-1", stopReason: "end_turn" });
      await Bun.sleep(0);
      expect(switched).toBe(false);
      gate.release();
      await control;
      await Bun.sleep(0);
      expect(switched).toBe(false);
      h.activity.observe("peri/agent_event_done", { sessionId: "ses-1", requestId: "run-2", stopReason: "end_turn" });
      expect((await next).sessionId).toBe("ses-2");
    } finally {
      gate.release();
      h.activity.clear();
    }
  });

  // 断开连接后释放旧等待，但旧排队请求不得转移到替换后的 Agent 执行。
  test("物理连接更换释放旧活动等待且拒绝旧排队请求", async () => {
    const h = createHarness();
    await h.create();
    notify(h.activity, "user_input_run_started", { generation: "generation-1", request_id: "run-1" });
    const next = h.create().catch((error: unknown) => error);
    await Bun.sleep(0);
    const oldActivity = h.activity;
    h.state.connection = {
      async newSession() {
        return { sessionId: "replacement", configOptions: [] };
      },
    } as unknown as acp.ClientSideConnection;
    h.state.sessionActivity = new PeriSessionActivity();
    oldActivity.clear();
    const failure = await next;
    expect(failure).toBeInstanceOf(Error);
    expect(failure instanceof Error ? failure.message : "").toContain("Agent connection changed");
    expect((await h.create()).sessionId).toBe("replacement");
  });
});
