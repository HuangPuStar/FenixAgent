import { expect, test } from "bun:test";
import type * as acp from "@agentclientprotocol/sdk";
import { AcpDispatcher, createAcpSessionState } from "acp-link/acp-dispatcher";
import { PeriSessionLifecycle } from "../acp/peri-session-lifecycle";

/** 可控门闩让并发断言依赖真实执行阶段，而非计时猜测。 */
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// 重复取消已在本地收口的排队任务，不能清理队首任务仍在等待的权限。
test("排队 prompt 重复取消保留其他 turn 的权限且不执行迟到请求", async () => {
  const state = createAcpSessionState();
  const started = gate();
  const finish = gate();
  const delivered: string[] = [];
  const permissions: unknown[] = [];
  const executed: string[] = [];
  state.connection = {
    async cancel({ sessionId }: { sessionId: string }) {
      delivered.push(sessionId);
    },
  } as unknown as acp.ClientSideConnection;
  state.sessionId = "ses-A";
  state.agentCapabilities = { sessionCapabilities: { close: {}, resume: {} } };
  const lifecycle = new PeriSessionLifecycle(() => state);
  const dispatcher = new AcpDispatcher(state, { send: () => {}, createSessionOperations: () => lifecycle });
  const cancel = (id: number) =>
    dispatcher.handleMessage({ jsonrpc: "2.0", id, method: "session/cancel", params: { sessionId: "ses-B" } });
  state.pendingPermissions.set("perm-A", {
    resolve: (value) => permissions.push(value),
    timeout: setTimeout(() => {}, 5000),
  });
  try {
    const active = lifecycle.prompt(
      "ses-A",
      async () => {
        started.resolve();
        await finish.promise;
        return { stopReason: "end_turn" };
      },
      { cwd: "/workspace" },
    );
    await started.promise;
    const queued = lifecycle.prompt(
      "ses-B",
      async () => {
        executed.push("ses-B");
        return { stopReason: "end_turn" };
      },
      { cwd: "/workspace" },
    );
    await cancel(1);
    expect(await queued).toEqual({ stopReason: "cancelled" });
    await cancel(2);
    expect(state.pendingPermissions.size).toBe(1);
    expect(permissions).toEqual([]);
    expect(delivered).toEqual([]);
    finish.resolve();
    expect(await active).toEqual({ stopReason: "end_turn" });
    await Bun.sleep(0);
    expect(executed).toEqual([]);
  } finally {
    finish.resolve();
    for (const permission of state.pendingPermissions.values()) clearTimeout(permission.timeout);
  }
});

// 旧连接的队列只能失败，不能把已授权请求迁移到新 Agent 进程产生副作用。
test("连接替换拒绝旧排队操作，后续新请求可正常执行", async () => {
  const state = createAcpSessionState();
  const first = {} as acp.ClientSideConnection;
  const second = {} as acp.ClientSideConnection;
  state.connection = first;
  const lifecycle = new PeriSessionLifecycle(() => state);
  const started = gate();
  const finish = gate();
  const active = lifecycle.run(null, async () => {
    started.resolve();
    await finish.promise;
    return { sessionId: "ses-old" };
  });
  await started.promise;
  let executed = false;
  const queued = lifecycle.run(null, async () => {
    executed = true;
    return {};
  });
  const settled = Promise.allSettled([active, queued]);
  state.connection = second;
  finish.resolve();
  for (const result of await settled) {
    expect(result.status).toBe("rejected");
    if (result.status === "rejected") expect(String(result.reason)).toContain("connection changed");
  }
  expect(executed).toBe(false);
  expect(
    await lifecycle.run(null, async (connection) => ({ sessionId: connection === second ? "ses-new" : "wrong" })),
  ).toEqual({ sessionId: "ses-new" });
});
