import { afterEach, expect, test } from "bun:test";
import { EditingError } from "@fenix/file-editing/contracts";
import { createStubSessionAuthGuardPlugin, resetTestAuth, setTestAuth } from "../../__tests__/guard-stubs";
import type { MachineFileEditingFacade } from "../facades/file-editing-facade";
import { createWebFileEditingRoutes } from "../routes/web/file-editing";

afterEach(resetTestAuth);
const calls: Array<unknown[]> = [];
const status = {
  id: "office-1",
  state: "editing" as const,
  conflict: false,
  version: "v1",
  lastSavedAt: null,
  expiresAt: Date.now() + 1000,
};
const facade: MachineFileEditingFacade = {
  async capabilities(actor, id) {
    calls.push([actor, id]);
    return { textMaxBytes: 2 * 1024 * 1024, office: { enabled: false, extensions: [], maxBytes: 0 } };
  },
  async open(actor, id, path) {
    calls.push([actor, id, path]);
    return { ...status, maxBytes: 1024, initialization: { scriptUrl: "https://docs.example.test/api.js", config: {} } };
  },
  async status() {
    return status;
  },
  async save(actor, id, opId, confirmSaveId) {
    calls.push([actor, id, opId, confirmSaveId]);
    return { saveId: "save-1" };
  },
  async overwrite() {
    throw new EditingError("conflict", "changed again");
  },
  async close() {},
  async discard(actor, id, sequence) {
    calls.push([actor, id, sequence]);
  },
  async cancelRefresh(actor, id, sequence) {
    calls.push([actor, id, sequence]);
    return status;
  },
};
const routes = createWebFileEditingRoutes({ authGuardPlugin: createStubSessionAuthGuardPlugin() }, facade);
function authenticate() {
  setTestAuth({
    user: { id: "u1", email: "u@example.test", name: "U" },
    authContext: { organizationId: "o1", userId: "u1", role: "member" },
  });
}

// 编辑会话控制接口必须由宿主同一份认证守卫保护。
test("editing control endpoints require authentication", async () => {
  resetTestAuth();
  expect((await routes.handle(new Request("http://localhost/environments/e1/file-editing-capabilities"))).status).toBe(
    401,
  );
});

// 新增文本能力经过真实响应schema保留，旧形状仍可读取并由新前端保守禁用编辑。
test.each([
  undefined,
  { enabled: false, reason: "machine-upgrade-required" },
])("capability responses preserve text declaration %j", async (text) => {
  authenticate();
  const capabilityRoutes = createWebFileEditingRoutes(
    { authGuardPlugin: createStubSessionAuthGuardPlugin() },
    {
      ...facade,
      capabilities: async () => ({
        textMaxBytes: 2097152,
        ...(text ? { text } : {}),
        office: { enabled: false, extensions: [], maxBytes: 0 },
      }),
    },
  );
  const response = await capabilityRoutes.handle(
    new Request("http://localhost/environments/e1/file-editing-capabilities"),
  );
  expect(response.status).toBe(200);
  expect((await response.json()).data.text).toEqual(text);
});

// 路由只转交已认证身份和稳定环境 ID，不接受浏览器伪造属主。
test("office creation projects actor and rejects forged ownership fields", async () => {
  authenticate();
  const response = await routes.handle(
    new Request("http://localhost/environments/e1/office-edit-sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "user/report.xlsx" }),
    }),
  );
  expect(response.status).toBe(200);
  expect(calls.at(-1)).toEqual([{ organizationId: "o1", userId: "u1", role: "member" }, "e1", "user/report.xlsx"]);
  const forged = await routes.handle(
    new Request("http://localhost/environments/e1/office-edit-sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "a.xlsx", userId: "other" }),
    }),
  );
  expect(forged.status).toBe(422);
});

// 保存操作 ID透传且冲突使用标准 code，浏览器可以准确进入裁决状态。
test("save forwards stable operation id and conflict errors retain their code", async () => {
  authenticate();
  const response = await routes.handle(
    new Request("http://localhost/office-edit-sessions/office-1/save", {
      method: "POST",
      headers: { "content-type": "application/json", "x-file-op-id": "op-save-1" },
      body: "{}",
    }),
  );
  expect(response.status).toBe(200);
  expect(calls.at(-1)?.slice(2)).toEqual(["op-save-1", undefined]);
  const conflict = await routes.handle(
    new Request("http://localhost/office-edit-sessions/office-1/overwrite", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
  expect(conflict.status).toBe(409);
  expect((await conflict.json()).error.code).toBe("conflict");
});

// 覆盖回执必须透传原操作标识，供丢失保存响应的浏览器校验写入归属。
test("overwrite returns the original save operation and committed receipt", async () => {
  authenticate();
  const receipt = { ...status, saveId: "saved", saveOpId: "original-op", lastSavedAt: 1 };
  const app = createWebFileEditingRoutes(
    { authGuardPlugin: createStubSessionAuthGuardPlugin() },
    { ...facade, overwrite: async () => receipt },
  );
  const response = await app.handle(
    new Request("http://localhost/office-edit-sessions/office-1/overwrite", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
  expect(await response.json()).toEqual({ success: true, data: receipt });
});

// 刷新与取消必须绑定同一属主、会话和正整数序号；显式放弃仍可直接撤销。
test("refresh revocation and cancellation forward the same scoped sequence", async () => {
  authenticate();
  const url = "http://localhost/office-edit-sessions/office-1";
  const actor = { organizationId: "o1", userId: "u1", role: "member" };
  const discard = (query: string) => routes.handle(new Request(url + query, { method: "DELETE" }));
  expect((await discard("?refreshSequence=3")).status).toBe(422);
  const action = (name: string, sequence: number) =>
    routes.handle(
      new Request(`${url}/${name}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sequence }),
      }),
    );
  expect((await action("refresh", 3)).status).toBe(200);
  expect(calls.at(-1)).toEqual([actor, "office-1", 3]);
  expect((await action("refresh", 0)).status).toBe(422);
  expect((await action("cancel-refresh", 3)).status).toBe(200);
  expect(calls.at(-1)).toEqual([actor, "office-1", 3]);
  expect((await action("cancel-refresh", -1)).status).toBe(422);
  expect((await discard("")).status).toBe(200);
  expect(calls.at(-1)).toEqual([actor, "office-1", undefined]);
});

// 未确认写回的原操作编号需要穿过响应校验，供浏览器安全重试。
test("session status exposes the operation required for upload recovery", async () => {
  authenticate();
  const receipt = { ...status, state: "save-failed" as const, saveId: "a", unconfirmedSaveOpId: "original-op" };
  const app = createWebFileEditingRoutes(
    { authGuardPlugin: createStubSessionAuthGuardPlugin() },
    { ...facade, status: async () => receipt },
  );
  const response = await app.handle(new Request("http://localhost/office-edit-sessions/office-1"));
  expect(await response.json()).toEqual({ success: true, data: receipt });
});

// 读回请求必须携带有效的保存编号，不能退化为普通保存。
test("save readback preserves both identities and rejects an empty receipt", async () => {
  authenticate();
  const confirm = (confirmSaveId: string) =>
    routes.handle(
      new Request("http://localhost/office-edit-sessions/office-1/save", {
        method: "POST",
        headers: { "content-type": "application/json", "x-file-op-id": "op-save-1" },
        body: JSON.stringify({ confirmSaveId }),
      }),
    );
  expect((await confirm("original")).status).toBe(200);
  expect(calls.at(-1)?.slice(2)).toEqual(["op-save-1", "original"]);
  expect((await confirm("")).status).toBe(422);
});
