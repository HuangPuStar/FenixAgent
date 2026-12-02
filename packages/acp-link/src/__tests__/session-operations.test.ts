import { expect, test } from "bun:test";
import type * as acp from "@agentclientprotocol/sdk";
import { createAcpSessionState } from "../acp-session-state";
import { createSessionOperations } from "../session-operations";

// 引擎未注入策略时，即使声明close能力也必须保持原有并发，不推断厂商会话规则。
test("默认会话操作保持并发且不注入 close 或 resume", async () => {
  const state = createAcpSessionState();
  state.connection = {} as acp.ClientSideConnection;
  state.agentCapabilities = { sessionCapabilities: { close: {}, resume: {} } };
  const operations = createSessionOperations(() => state);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started: string[] = [];
  const operation = async (sessionId: string) => {
    started.push(sessionId);
    await gate;
    return { stopReason: "end_turn" as const };
  };
  const first = operations.prompt("ses-A", () => operation("ses-A"), { cwd: "/workspace" });
  const second = operations.prompt("ses-B", () => operation("ses-B"), { cwd: "/workspace" });
  try {
    expect(started).toEqual(["ses-A", "ses-B"]);
    expect(operations.cancelQueued("ses-B")).toBe(false);
    operations.forget("ses-A");
  } finally {
    release();
  }
  expect(await Promise.all([first, second])).toEqual([{ stopReason: "end_turn" }, { stopReason: "end_turn" }]);
});
