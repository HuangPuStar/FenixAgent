import { describe, expect, test } from "bun:test";
import type * as acp from "@agentclientprotocol/sdk";
import { createAcpSessionState } from "acp-link/acp-dispatcher";
import { PeriSessionLifecycle } from "../acp/peri-session-lifecycle";

/** 控制 turn 与短控制操作的完成顺序，避免用执行耗时判断并发。 */
function createGate(): { ready: Promise<void>; release(): void } {
  let release = () => {};
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

/** 等待生命周期产生可观察结果，失败时保留具体阶段。 */
async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("会话控制操作未按期执行");
    await Bun.sleep(1);
  }
}

/** 模拟 Agent 的单 attachment 约束，控制只能修改当前已附着的会话。 */
function createHarness() {
  let attached: string | null = null;
  let sequence = 0;
  let activePrompts = 0;
  const modes = new Map<string, string>();
  const resumedDirectories: Array<{ sessionId: string; cwd: string }> = [];
  const requireAttached = (sessionId: string) => {
    if (attached !== sessionId) throw new Error("session not attached");
  };
  const raw = {
    async newSession() {
      if (attached) throw new Error("close required");
      attached = `ses-${++sequence}`;
      return { sessionId: attached, configOptions: [] };
    },
    async resumeSession(params: acp.ResumeSessionRequest) {
      if (attached && attached !== params.sessionId) throw new Error("close required");
      attached = params.sessionId;
      resumedDirectories.push({ sessionId: params.sessionId, cwd: params.cwd });
      return { configOptions: [] };
    },
    async extMethod(name: string, params: { sessionId: string }) {
      if (name !== "session/close") throw new Error(`Unexpected extension: ${name}`);
      requireAttached(params.sessionId);
      if (activePrompts > 0) throw new Error("active prompt closed");
      attached = null;
      return {};
    },
    async setSessionMode(params: acp.SetSessionModeRequest) {
      requireAttached(params.sessionId);
      modes.set(params.sessionId, params.modeId);
      return {};
    },
  };
  const connection = raw as unknown as acp.ClientSideConnection;
  const state = createAcpSessionState();
  state.connection = connection;
  state.agentCapabilities = { loadSession: true, sessionCapabilities: { close: {}, resume: {} } };
  const lifecycle = new PeriSessionLifecycle(() => state);
  return {
    lifecycle,
    modes,
    resumedDirectories,
    isPromptActive: () => activePrompts > 0,
    create: async (cwd: string): Promise<string> => {
      const result = await lifecycle.run(null, (agent) => agent.newSession({ cwd, mcpServers: [] }), { cwd });
      return result.sessionId;
    },
    prompt(sessionId: string, cwd: string, gate: ReturnType<typeof createGate>, onStart: () => void) {
      return lifecycle.prompt(
        sessionId,
        async () => {
          requireAttached(sessionId);
          activePrompts++;
          onStart();
          try {
            await gate.ready;
            requireAttached(sessionId);
            return { stopReason: "end_turn" };
          } finally {
            activePrompts--;
          }
        },
        { cwd },
      );
    },
  };
}

describe("单 attachment 会话的短控制操作", () => {
  // 同会话 mode/input 控制必须能在回复期间完成，不能排在当前 prompt 后。
  test("活动会话的控制立即完成且不打断当前 prompt", async () => {
    const h = createHarness();
    const sessionId = await h.create("/workspace/A");
    const gate = createGate();
    let started = false;
    const prompt = h.prompt(sessionId, "/workspace/A", gate, () => {
      started = true;
    });
    try {
      await until(() => started);
      let controlled = false;
      const control = h.lifecycle.withSession(
        sessionId,
        async (connection) => {
          await connection.setSessionMode({ sessionId, modeId: "bypass" });
          controlled = true;
        },
        { cwd: "/workspace/A" },
      );
      await until(() => controlled);
      await control;
      expect(h.modes.get(sessionId)).toBe("bypass");
      expect(h.resumedDirectories).toEqual([]);
      gate.release();
      expect(await prompt).toEqual({ stopReason: "end_turn" });
    } finally {
      gate.release();
    }
  });

  // detached B 的控制不能关闭正在回复的 A，须等 A 完成后恢复 B。
  test("其他会话控制等待当前 prompt 终态后恢复目标会话", async () => {
    const h = createHarness();
    const first = await h.create("/workspace/A");
    const second = await h.create("/workspace/B");
    const gate = createGate();
    let started = false;
    const prompt = h.prompt(first, "/workspace/A", gate, () => {
      started = true;
    });
    try {
      await until(() => started);
      const control = h.lifecycle.withSession(
        second,
        (connection) => connection.setSessionMode({ sessionId: second, modeId: "plan" }),
        { cwd: "/workspace/B" },
      );
      await Bun.sleep(0);
      expect(h.modes.has(second)).toBe(false);
      gate.release();
      expect(await prompt).toEqual({ stopReason: "end_turn" });
      await control;
      expect(h.modes.get(second)).toBe("plan");
      expect(h.resumedDirectories.at(-1)).toEqual({ sessionId: second, cwd: "/workspace/B" });
    } finally {
      gate.release();
    }
  });

  // 恢复应使用目标会话创建时的目录，不能沿用另一个调用方传入的默认目录。
  test("detached 控制恢复会话时保留原 cwd", async () => {
    const h = createHarness();
    const first = await h.create("/workspace/A");
    await h.create("/workspace/B");
    await h.lifecycle.withSession(
      first,
      (connection) => connection.setSessionMode({ sessionId: first, modeId: "default" }),
      { cwd: "/workspace/default" },
    );
    expect(h.resumedDirectories).toEqual([{ sessionId: first, cwd: "/workspace/A" }]);
    expect(h.modes.get(first)).toBe("default");
  });

  // prompt 已完成仍不能越过尚在途的同会话控制，否则控制会写入已被关闭的 attachment。
  test("切换等待活动会话尚未完成的控制操作", async () => {
    const h = createHarness();
    const first = await h.create("/workspace/A");
    const promptGate = createGate();
    const controlGate = createGate();
    let promptStarted = false;
    let controlStarted = false;
    const prompt = h.prompt(first, "/workspace/A", promptGate, () => {
      promptStarted = true;
    });
    try {
      await until(() => promptStarted);
      const control = h.lifecycle.withSession(
        first,
        async (connection) => {
          controlStarted = true;
          await controlGate.ready;
          await connection.setSessionMode({ sessionId: first, modeId: "bypass" });
        },
        { cwd: "/workspace/A" },
      );
      await until(() => controlStarted);
      promptGate.release();
      await until(() => !h.isPromptActive());
      let switched = false;
      const next = h.create("/workspace/B").then((sessionId) => {
        switched = true;
        return sessionId;
      });
      await Bun.sleep(0);
      expect(switched).toBe(false);
      controlGate.release();
      await control;
      expect(await prompt).toEqual({ stopReason: "end_turn" });
      expect(await next).toBe("ses-2");
      expect(h.modes.get(first)).toBe("bypass");
    } finally {
      promptGate.release();
      controlGate.release();
    }
  });
});
