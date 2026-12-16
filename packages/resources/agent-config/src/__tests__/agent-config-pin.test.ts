import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { resetAllStubs } from "@fenix/platform-sdk/testing";
import { agentConfigResource } from "../server/access/agent-config-resource";
import { AgentConfigFacade } from "../server/facades/agent-config-facade";
import { createWebConfigAgentsRoutes } from "../server/routes/web/config/agents";
import {
  createStubAgentConfigServerModule,
  createStubAgentConfigService,
  initializeAgentConfigModuleConfig,
  installAgentConfigModule,
} from "../server/testing";
import {
  createFakeAccessControl,
  createRecordingScopeStore,
  createTestAgentPreferencesPort,
  denied,
  FIXTURE_NOW,
  resetAgentModuleStub,
  resetAgentPreferences,
  scopedAgent,
  stubAgentPreferences,
} from "./fixtures";
import {
  createStubSessionAuthGuardPlugin,
  resetTestAuth,
  setTestActorWithoutOrganization,
  setTestAuth,
} from "./guard-stubs";

const local = scopedAgent({ id: crypto.randomUUID(), organizationId: "reader-org" });
const shared = scopedAgent({
  id: crypto.randomUUID(),
  organizationId: "source",
  ownerUserId: "author",
  visibility: "public",
});
const subject = { organizationId: "reader-org", userId: "reader" };
const target = { ...subject, agentConfigId: shared.id };
const web = createWebConfigAgentsRoutes({
  authGuardPlugin: createStubSessionAuthGuardPlugin(),
  userAgentPreferences: createTestAgentPreferencesPort(),
});

function request(method: "GET" | "PUT" | "DELETE", id = shared.id, init?: RequestInit) {
  const path = method === "GET" ? "/config/agents" : `/config/agents/${id}/pin`;
  return web.handle(new Request(`http://localhost${path}`, { method, ...init }));
}

function install() {
  let visible = [local, shared];
  const listPins = mock(async () => new Map([[shared.id, FIXTURE_NOW]]));
  const pin = mock(async () => FIXTURE_NOW);
  const unpin = mock(async () => {});
  const service = createStubAgentConfigService({
    list: async ({ access }) => {
      expect(access.action).toBe("read");
      return { items: visible, total: visible.length };
    },
    findById: async ({ access, resourceId }) => {
      expect(access.action).toBe("read");
      return visible.find((row) => row.id === resourceId);
    },
    listPins,
    pin,
    unpin,
  });
  const facade = new AgentConfigFacade(service, {
    resource: agentConfigResource.definition,
    scopeStore: createRecordingScopeStore().store,
    accessControl: createFakeAccessControl({
      authorize: async ({ action }) => {
        if (action !== "read") denied();
      },
      resolveAccessMany: async ({ resourceIds }) => new Map(resourceIds.map((id) => [id, { actions: ["read"] }])),
    }),
  });
  installAgentConfigModule(createStubAgentConfigServerModule({ facade }));
  return {
    listPins,
    pin,
    unpin,
    revoke: () => {
      visible = [local];
    },
  };
}

beforeEach(() => {
  initializeAgentConfigModuleConfig();
  setTestAuth({ ...subject, role: "member" });
  stubAgentPreferences({ read: async () => ({ defaultAgent: local.name }) });
});

afterEach(() => {
  resetTestAuth();
  resetAgentModuleStub();
  resetAgentPreferences();
  resetAllStubs();
});

// 共享配置仍取访问者的个人偏好，列表保留原序和默认项，不可见时不再查其偏好。
test("GET 仅批量读取当前主体可见项的置顶时间", async () => {
  const { listPins, revoke } = install();
  const response = await request("GET");
  expect(response.status, await response.clone().text()).toBe(200);
  expect((await response.json()).data).toMatchObject({
    default_agent: local.name,
    agents: [
      { id: local.id, pinnedAt: null },
      { id: shared.id, pinnedAt: FIXTURE_NOW.toISOString(), access: { actions: ["read"] } },
    ],
  });
  expect(listPins).toHaveBeenCalledTimes(1);
  expect(listPins).toHaveBeenCalledWith({ ...subject, agentConfigIds: [local.id, shared.id] });
  revoke();
  const { data } = await (await request("GET")).json();
  expect(data.agents).toHaveLength(1);
  expect(data.agents[0].id).toBe(local.id);
  expect(listPins).toHaveBeenLastCalledWith({ ...subject, agentConfigIds: [local.id] });
});

// 无编辑权限或运行环境时，用户仍能操作共享智能体的个人偏好。
test("PUT 和 DELETE 对只读共享项返回生效值", async () => {
  const { pin, unpin } = install();
  for (const method of ["PUT", "DELETE"] as const) {
    const response = await request(method);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      data: { pinnedAt: method === "PUT" ? FIXTURE_NOW.toISOString() : null },
    });
  }
  expect(pin).toHaveBeenCalledWith(target);
  expect(unpin).toHaveBeenCalledWith(target);
});

// 隐藏和删除的目标统一按不可见处理，偏好不能用于重新取得读取权限。
test("撤销权限后两种操作都返回 404 且不写偏好", async () => {
  const { pin, unpin, revoke } = install();
  revoke();
  for (const method of ["PUT", "DELETE"] as const) {
    const response = await request(method);
    expect(response.status).toBe(404);
    expect((await response.json()).error.code).toBe("NOT_FOUND");
  }
  expect(pin).not.toHaveBeenCalled();
  expect(unpin).not.toHaveBeenCalled();
});

// 缺失组织上下文时必须在发起任何偏好操作前拒绝。
test("无当前组织返回 401", async () => {
  setTestActorWithoutOrganization();
  for (const method of ["PUT", "DELETE"] as const) expect((await request(method)).status).toBe(401);
});

// 身份只能来自认证上下文，拒绝携带写入主体或非 UUID 路径的请求。
test("置顶不接受伪造主体和无效资源 ID", async () => {
  const { pin } = install();
  const response = await request("PUT", shared.id, {
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId: "other" }),
  });
  expect(response.status).toBe(400);
  expect((await request("PUT", "invalid")).status).toBe(422);
  expect(pin).not.toHaveBeenCalled();
});
