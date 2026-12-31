import { expect, test } from "bun:test";
import { ApiChatSessionRegistry } from "../services/api-chat-session-registry";

const owner = {
  organizationId: "org",
  userId: "user",
  agentConfigId: "agent",
  environmentId: "env",
  instanceId: "inst_a",
  runtimeGeneration: 1,
};
// 长回复结束后仍有完整闲置窗口，不把执行时间计入闲置时间。
test("idle expiry starts when a successful turn releases its lease", () => {
  let now = 0;
  const registry = new ApiChatSessionRegistry({ now: () => now, ttlMs: 100 });
  const lease = registry.reserve(owner);
  registry.confirm(lease, "ses_private");
  now = 150;
  registry.release(lease, "completed");
  now = 249;
  expect(registry.acquire(lease.handle, owner)).toBe(lease);
  registry.release(lease, "completed");
  now = 350;
  expect(() => registry.acquire(lease.handle, owner)).toThrow("Session unavailable");
});
// 句柄绑定主体与实例代次，只有成功完成的会话可以继续。
test("handles bind owner, generation and one active turn", () => {
  let now = 0;
  const registry = new ApiChatSessionRegistry({ now: () => now, ttlMs: 100, perOwner: 2, maxEntries: 3 });
  const reservation = registry.reserve(owner);
  registry.confirm(reservation, "ses_private");
  registry.release(reservation, "completed");
  expect(reservation.handle).toStartWith("fcs_");
  expect(reservation.handle).not.toContain("ses_private");
  expect(() => registry.acquire(reservation.handle, { ...owner, userId: "other" })).toThrow("Session unavailable");
  const lease = registry.acquire(reservation.handle, owner);
  expect(() => registry.acquire(reservation.handle, owner)).toThrow("Session busy");
  registry.release(lease, "completed");
  now = 101;
  expect(() => registry.acquire(reservation.handle, owner)).toThrow("Session unavailable");
});
// 容量在 prompt 前预留，不能淘汰活动会话或挤掉其他请求。
test("capacity evicts idle entries only and cancellation invalidates", () => {
  const registry = new ApiChatSessionRegistry({ perOwner: 2, maxEntries: 2 });
  const first = registry.reserve(owner),
    second = registry.reserve(owner);
  expect(() => registry.reserve(owner)).toThrow("Session capacity reached");
  registry.confirm(first, "ses_a");
  registry.release(first, "completed");
  const third = registry.reserve(owner);
  expect(() => registry.acquire(first.handle, owner)).toThrow("Session unavailable");
  registry.release(third, "failed");
  registry.release(second, "failed");
  const next = registry.reserve(owner);
  registry.confirm(next, "ses_b");
  registry.release(next, "completed");
  registry.invalidateInstance(owner.instanceId);
  expect(() => registry.acquire(next.handle, owner)).toThrow("Session unavailable");
});
// prompt 已发出后的中断不再删除句柄：持有 X-Session-Id 的调用方仍可续聊恢复存档会话。
test("interrupted turns with a confirmed session keep the handle resumable", () => {
  const registry = new ApiChatSessionRegistry();
  const lease = registry.reserve(owner);
  registry.confirm(lease, "ses_private");
  registry.release(lease, "interrupted");
  expect(registry.acquire(lease.handle, owner)).toBe(lease);
});
// 中断保留的句柄与正常完成的句柄共用同一 30 分钟滑动 TTL：窗口关闭后续聊同样 409。
test("interrupted handle expires after the same idle ttl", () => {
  let now = 0;
  const registry = new ApiChatSessionRegistry({ now: () => now, ttlMs: 100 });
  const lease = registry.reserve(owner);
  registry.confirm(lease, "ses_private");
  now = 150;
  registry.release(lease, "interrupted");
  now = 249;
  expect(registry.acquire(lease.handle, owner)).toBe(lease);
  registry.release(lease, "interrupted");
  now = 350;
  expect(() => registry.acquire(lease.handle, owner)).toThrow("Session unavailable");
});
// 未确认 ACP session 的中断条目无可恢复身份，保留只会占容量配额，必须删除。
test("interrupted turns without a confirmed session lose their handle", () => {
  const registry = new ApiChatSessionRegistry();
  const lease = registry.reserve(owner);
  registry.release(lease, "interrupted");
  expect(() => registry.acquire(lease.handle, owner)).toThrow("Session unavailable");
});
// 握手/会话载入失败仍立即失效句柄，下一轮得到明确的 409 而不是静默错接。
test("failed turns always lose their handle", () => {
  const registry = new ApiChatSessionRegistry();
  const lease = registry.reserve(owner);
  registry.confirm(lease, "ses_private");
  registry.release(lease, "failed");
  expect(() => registry.acquire(lease.handle, owner)).toThrow("Session unavailable");
});
// 实例被回收或显式 restart 后 runtime 代次变化不应阻断续聊：validate 放行并同步新代次与新实例。
test("validate tolerates runtime generation change and syncs the resolved instance", () => {
  const registry = new ApiChatSessionRegistry();
  const lease = registry.reserve(owner);
  registry.confirm(lease, "ses_private");
  registry.release(lease, "interrupted");
  const rebuilt = { ...owner, instanceId: "inst_b", runtimeGeneration: 7 };
  registry.validate(lease, rebuilt);
  expect(registry.acquire(lease.handle, rebuilt)).toBe(lease);
});
// 环境是 ACP 会话存档的落点：环境变化意味着存档不在新环境里，必须拒绝恢复。
test("validate still rejects a different environment", () => {
  const registry = new ApiChatSessionRegistry();
  const lease = registry.reserve(owner);
  registry.confirm(lease, "ses_private");
  registry.release(lease, "interrupted");
  expect(() => registry.validate(lease, { ...owner, environmentId: "env_other" })).toThrow("Session unavailable");
  expect(() => registry.acquire(lease.handle, owner)).toThrow("Session unavailable");
});
// 实例维度之外的主体/Agent 绑定维度在 validate 阶段仍硬校验：resolved context 异常不得静默放行。
// 每个维度用独立 registry 的独立 lease：mismatch 即 remove，复用同一条目会让后续断言落在
// 「条目已删」而非目标维度校验上。
test("validate still rejects changed subject or agent binding", () => {
  const registry = new ApiChatSessionRegistry();
  for (const mismatch of [{ userId: "other" }, { agentConfigId: "agent_other" }, { environmentId: "env_other" }]) {
    const lease = registry.reserve(owner);
    registry.confirm(lease, "ses_private");
    registry.release(lease, "interrupted");
    expect(() => registry.validate(lease, { ...owner, ...mismatch })).toThrow("Session unavailable");
    expect(() => registry.acquire(lease.handle, owner)).toThrow("Session unavailable");
  }
});
