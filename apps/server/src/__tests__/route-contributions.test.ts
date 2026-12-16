import { beforeEach, expect, test } from "bun:test";
import { agentConcurrencyPolicy } from "@fenix/agent-runtime/db";
import type { ModuleContribution, ModuleManifest } from "@fenix/platform-sdk";
import { initializeTestApplicationInfrastructure } from "@fenix/platform-sdk/testing";
import { Elysia } from "elysia";
import { CE_ASSEMBLY_PROFILE_PATH } from "../assembly-config";
import { bootstrapServerAssembly } from "../bootstrap";
import {
  API_SLOT,
  APP_SLOT,
  mountServerRouteContribution,
  resetRouteContributions,
  takeRouteContributions,
  WEB_CONFIG_SLOT,
  WEB_SLOT,
} from "../bootstrap/route-contributions";
import { loadServerEnv } from "../env-loader";

/**
 * 装配期路由贡献的登记契约（1.5e）。
 *
 * 时序是这里的关键：`bootstrapServerAssembly()` 跑在宿主 app 构造之前（review §3.3），贡献只能先被
 * 「构造 + 登记到槽」，再由 `createWebApp` / `createApiApp` / 顶层根 app 从槽里取出挂载。因此本文件锁定
 * 四件事——按槽分组、未知槽当场失败、贡献构造函数必须产出 Elysia 实例、兜底路由靠自己的大 `order` 排在
 * 同槽末尾；真实的端到端装配（真实 profile + 真实 registry）由 `module-assembly.test.ts` 与手工启动验证
 * 覆盖。
 */

/** fixture profile：只启用 probe 这一个资源模块，Shell 槽位沿用发布组合的绑定。 */
const probeProfile = {
  identity: "identity",
  accessControl: "access-control",
  agentRuntime: "agent-runtime",
  webShell: "default",
  resources: ["probe"],
  web: [],
};

/** 三个基础模块 + 一个声明了给定贡献的资源模块；其余模块与本用例无关，不注册。 */
function manifestsWith(contributions: readonly ModuleContribution[]): readonly ModuleManifest[] {
  return [
    { id: "identity", kind: "identity", dependsOn: [], create: () => ({ id: "identity" }) },
    { id: "access-control", kind: "access-control", dependsOn: [], create: () => ({ id: "access-control" }) },
    {
      id: "agent-runtime",
      kind: "agent-runtime",
      dependsOn: ["access-control"],
      create: () => ({ id: "agent-runtime" }),
    },
    { id: "probe", kind: "resource", dependsOn: [], contributions, create: () => ({ id: "probe" }) },
    { id: "default", kind: "web-shell", dependsOn: [] },
  ] satisfies readonly ModuleManifest[];
}

/** 贡献构造函数要产出的最小路由实例；插件名按路径区分，避免 Elysia 按 name 静默去重。 */
function routeInstance(path: string): Elysia {
  return new Elysia({ name: `probe-${path}` }).get(path, () => "ok");
}

/** 槽内路由的 `方法 路径` 列表；用来断言「贡献去了哪一面、注册了哪些端点」而不只是数量。 */
function slottedRoutes(slot: string): string[] {
  return takeRouteContributions(slot).flatMap((routes) =>
    routes.routes.flatMap((route) =>
      (Array.isArray(route.method) ? route.method : [route.method]).map((method) => `${method} ${route.path}`),
    ),
  );
}

async function assemble(contributions: readonly ModuleContribution[]): Promise<void> {
  await bootstrapServerAssembly({
    profile: probeProfile,
    manifests: manifestsWith(contributions),
    loadEnv: () => ({}),
    mountContribution: mountServerRouteContribution,
  });
}

/**
 * 真实 profile 装配的输入：宿主 `env.ts` 必填的 `DATABASE_URL`、有本地兜底值的 `RCS_API_KEYS`，以及
 * workflow-v2 三枚（可选）。值与 `assembly-env.test.ts` 的 `baseInput` 同口径，只为让取值确定，不参与断言。
 *
 * 「不读进程环境」是刻意的：本仓的 `.env` 不保证含上游账号（联调方自己注入），宿主 `DATABASE_URL` 也可能只在
 * 本机存在。依赖进程环境会让门禁的通过与否取决于开发者本机文件——`bun test` 在本机自动读 `.env`、CI 没有，
 * 同一份代码两边得出相反结论。
 */
const ASSEMBLY_ENV_INPUT = {
  DATABASE_URL: "postgres://127.0.0.1:5432/fenix",
  RCS_API_KEYS: "test-api-keys",
  WORKFLOW_V2_PLATFORM_ACCOUNT_EMAIL: "workflow-v2@example.test",
  WORKFLOW_V2_PLATFORM_ACCOUNT_PASSWORD: "test-password",
  WORKFLOW_V2_TICKET_SECRET: "test-ticket-secret",
} as const;

beforeEach(() => {
  resetRouteContributions();
});

// 贡献按 slot 分组登记：`/web`、`/web/config`、`/api` 与顶层 `app` 是四个聚合实例，挂错面等于整组端点前缀错位。
test("路由贡献按聚合槽登记", async () => {
  await assemble([
    { id: "probe.web", kind: "app-route", slot: WEB_SLOT, value: () => routeInstance("/probe") },
    { id: "probe.config", kind: "app-route", slot: WEB_CONFIG_SLOT, value: () => routeInstance("/config/probe") },
    { id: "probe.api", kind: "app-route", slot: API_SLOT, value: () => routeInstance("/api/probe") },
    { id: "probe.app", kind: "app-route", slot: APP_SLOT, value: () => routeInstance("/probe-app") },
  ]);

  expect(slottedRoutes(WEB_SLOT)).toEqual(["GET /probe"]);
  expect(slottedRoutes(WEB_CONFIG_SLOT)).toEqual(["GET /config/probe"]);
  expect(slottedRoutes(API_SLOT)).toEqual(["GET /api/probe"]);
  expect(slottedRoutes(APP_SLOT)).toEqual(["GET /probe-app"]);
});

// 未启用任何贡献到某一面的模块时，槽是空数组而不是报错：profile 决定哪些面有路由。
test("没有贡献的槽为空数组", async () => {
  await assemble([{ id: "probe.web", kind: "app-route", slot: WEB_SLOT, value: () => routeInstance("/probe") }]);

  expect(slottedRoutes(WEB_CONFIG_SLOT)).toEqual([]);
});

// 非 app-route 的贡献（协议、生命周期）在 1.5 内没有消费方，必须被跳过而不是被误挂到路由面上。
test("非 app-route 的贡献不进入槽", async () => {
  await assemble([{ id: "probe.lifecycle", kind: "lifecycle", slot: WEB_SLOT, value: () => routeInstance("/probe") }]);

  expect(slottedRoutes(WEB_SLOT)).toEqual([]);
});

// 未知槽名必须当场失败：静默丢弃一个路由贡献等于让整组端点消失，比启动失败更难排查。
test("未知聚合槽名拒绝装配", async () => {
  await expect(
    assemble([{ id: "probe.unknown", kind: "app-route", slot: "content", value: () => routeInstance("/probe") }]),
  ).rejects.toThrow('指向未知聚合槽 "content"');
});

// 默认槽是 `app`：不声明 slot 的贡献落在顶层应用面，且与显式写 `slot: "app"` 等价（1.5f-1b 起该槽有读者）。
test("未声明 slot 的贡献落在顶层 app 槽", async () => {
  await assemble([{ id: "probe.default", kind: "app-route", value: () => routeInstance("/probe") }]);

  expect(slottedRoutes(APP_SLOT)).toEqual(["GET /probe"]);
});

// 兜底通配路由靠贡献自己的大 `order` 排到同槽末尾：宿主不维护「谁必须最后挂」的清单，声明序在前也不
// 妨碍它被后移（`Array.sort` 自 ES2019 起稳定，同 order 的贡献才保持拓扑序与声明序）。
test("order 大的贡献在同一槽内最后挂载", async () => {
  await assemble([
    {
      id: "probe.app-late",
      kind: "app-route",
      slot: APP_SLOT,
      order: 100,
      value: () => routeInstance("/probe-late"),
    },
    { id: "probe.app", kind: "app-route", slot: APP_SLOT, value: () => routeInstance("/probe") },
  ]);

  expect(slottedRoutes(APP_SLOT)).toEqual(["GET /probe", "GET /probe-late"]);
});

// 贡献的 value 必须是惰性构造函数（manifest 是静态描述符，存不了实例）；类型写错要当场报错。
test("value 不是构造函数时拒绝装配", async () => {
  await expect(assemble([{ id: "probe.bad", kind: "app-route", slot: WEB_SLOT, value: "routes" }])).rejects.toThrow(
    "value 不是构造函数",
  );
});

// 构造函数必须产出 Elysia 实例：返回其它对象会在宿主 `.use()` 时才炸，报错点离装配点太远。
test("构造函数未返回 Elysia 实例时拒绝装配", async () => {
  await expect(
    assemble([{ id: "probe.bad", kind: "app-route", slot: WEB_SLOT, value: () => ({ routes: [] }) }]),
  ).rejects.toThrow("没有返回 Elysia 实例");
});

// 真实发布组合（真实 ce.json + 生成 registry + 真实模块工厂）的端到端登记：断言用 `toEqual` 而不是
// `toContain`——1.5e 每迁入一个包，这里就多一条路径，迁移进度因此有一份可执行的镜像，漏挂不会静默通过。
// 分组顺序即装配收集顺序（拓扑序 + manifest 内声明序），不是视觉分块。
test("真实 profile 装配后各包的路由进入对应槽", async () => {
  // channel 模块在装配期校验 LangBot 配置完整性；真实宿主总会声明这份配置，测试基础设施缺省是空表，
  // 这里补上「未启用 LangBot」的形态，否则装配会被误判为配置缺失。
  initializeTestApplicationInfrastructure({
    // 空策略表表示继承部署值；仍经过真实启动查询，不能跳过持久策略加载。
    database: {
      select: () => ({
        from: async (table: unknown) => {
          if (table !== agentConcurrencyPolicy) throw new Error("Unexpected assembly database read");
          return [];
        },
      }),
    },
    moduleConfigs: {
      channel: {
        langbotBaseUrl: undefined,
        langbotApiKey: undefined,
        imTokenSecret: undefined,
        imEventTextTtlHours: 24,
      },
    },
  });

  // 宿主与 workflow-v2 的必填键都不预设进程环境里有，按 `assembly-env.test.ts` 的同一口径经 `loadEnv`
  // 注入（fixture 在后，覆盖进程环境里的同名值），其余键仍取真实进程环境。
  // 显式钉住 ce.json：缺省会跟随部署面的 `RCS_ASSEMBLY_PROFILE_PATH`（本地覆盖成 ce-tickets 时，下面按
  // ce.json 写死的路由清单会多出 git/tickets 的入口，错在环境而不是路由贡献本身）。
  await bootstrapServerAssembly({
    mountContribution: mountServerRouteContribution,
    loadEnv: (definitions) => loadServerEnv(definitions, { ...process.env, ...ASSEMBLY_ENV_INPUT }),
    profilePath: CE_ASSEMBLY_PROFILE_PATH,
  });

  // 直接检查真实装配后的路由表，防止已退役端点从其它贡献重新挂入。
  const webRoutes = slottedRoutes(WEB_SLOT);
  expect(webRoutes).not.toContain("POST /meta-agent/ensure");
  const webApp = new Elysia({ prefix: "/web" });
  for (const routes of takeRouteContributions(WEB_SLOT)) webApp.use(routes);
  expect(webApp.routes.some((route) => route.path === "/web/meta-agent/ensure")).toBe(false);

  expect(webRoutes).toEqual([
    // identity
    "GET /api-keys",
    "POST /api-keys",
    "DELETE /api-keys/:id",
    "PUT /api-keys/:id",
    "GET /organizations",
    "GET /organizations/:id",
    "POST /organizations",
    "PUT /organizations/:id",
    "DELETE /organizations/:id",
    "POST /organizations/:id/set-active",
    "GET /organizations/:id/members",
    "GET /organizations/:id/member-candidates",
    "POST /organizations/:id/members",
    "DELETE /organizations/:id/members/:memberId",
    "PUT /organizations/:id/members/:memberId",
    // agent-runtime
    "POST /sessions/:id/events",
    "POST /sessions/:id/control",
    "POST /sessions/:id/interrupt",
    "GET /environments",
    "POST /environments",
    "GET /environments/:id",
    "PUT /environments/:id",
    "POST /environments/:id/enter",
    "DELETE /environments/:id",
    "GET /environments/:id/instances",
    "GET /instances/activity",
    "POST /instances/from-environment",
    "POST /instances/:id/stop",
    "POST /instances/:id/restart",
    "DELETE /instances/:id",
    // agent-runtime（会话分组，2026-10-15 chat space 批次新增贡献）
    "GET /chat-spaces",
    "POST /chat-spaces",
    "PATCH /chat-spaces/:id",
    "PUT /chat-spaces/:id/sessions/:sessionId",
    "DELETE /chat-spaces/sessions/:sessionId",
    // knowledge
    "GET /knowledgeBases",
    "POST /knowledgeBases",
    "GET /knowledgeBases/form-options",
    "GET /knowledgeBases/rerank-models",
    "GET /knowledgeBases/:id",
    "PATCH /knowledgeBases/:id",
    "DELETE /knowledgeBases/:id",
    // `models` 是 action 分发端点（body 带 `action`），随基础组留在 knowledge-bases 贡献内；资源与运行时两组
    // 拆到后续贡献后，它因此排在资源组之前（2026-09-25 按 Facade 拆文件的结构性后果，不是端点变更）。
    "POST /knowledgeBases/models",
    "POST /knowledgeBases/:id/resources/upload",
    "POST /knowledgeBases/:id/resources/url",
    "GET /knowledgeBases/:id/resources",
    "GET /knowledgeBases/:id/resources/:resourceId/file",
    "GET /knowledgeBases/:id/resources/:resourceId/pdf",
    "PATCH /knowledgeBases/:id/resources/:resourceId/enabled",
    "POST /knowledgeBases/:id/resources/:resourceId/reparse",
    "GET /knowledgeBases/:id/resources/:resourceId/chunks",
    "PATCH /knowledgeBases/:id/resources/:resourceId/chunks/:chunkId/enabled",
    "DELETE /knowledgeBases/:id/resources/:resourceId",
    "POST /knowledgeBases/:id/search",
    "POST /knowledgeBases/:id/graph/generate",
    "GET /knowledgeBases/:id/graph",
    "DELETE /knowledgeBases/:id/graph",
    "GET /knowledgeBases/:id/graph/progress",
    // memory
    "GET /hindsight/status",
    "GET /hindsight/graph",
    "GET /hindsight/bank-stats",
    "GET /hindsight/memories",
    "GET /hindsight/memories/:id",
    "DELETE /hindsight/memories/:id",
    "POST /hindsight/memories",
    "POST /hindsight/recall",
    "POST /hindsight/reflect",
    "GET /hindsight/documents",
    "POST /hindsight/documents",
    "DELETE /hindsight/documents/:id",
    "GET /hindsight/documents/:id/chunks",
    "GET /hindsight/mental-models",
    "GET /hindsight/mental-models/:id",
    "DELETE /hindsight/mental-models/:id",
    "GET /hindsight/entities",
    "GET /hindsight/entities/:id",
    "GET /hindsight/entities/graph",
    // agent-config（`/sidebar-config/` 无守卫，登录页也要用它）
    "GET /sidebar-config/",
    "GET /agent-sites/apps",
    "GET /agent-sites/apps/:id",
    "GET /agent-sites/apps/by-remote/:remoteAppId",
    "POST /agent-sites/apps",
    "PATCH /agent-sites/apps/:id",
    "DELETE /agent-sites/apps/:id",
    "POST /agent-sites/apps/:id/rotate-token",
    "PUT /agent-sites/apps/:id/files/:path",
    "POST /agent-sites/apps/:id/files/bundle",
    "POST /agent-sites/apps/:id/deploy",
    "GET /agent-sites/agent-configs/:agentConfigId/sites",
    "POST /agent-sites/agent-configs/:agentConfigId/sites/:siteAppId",
    "DELETE /agent-sites/agent-configs/:agentConfigId/sites/:siteAppId",
    "ALL /agent-sites/apps/:id/api/*",
    "POST /agent-generation",
    // channel（LangBot 控制面；数据面入站与 MCP 在 app 槽）
    "GET /channels/langbot/status",
    "GET /channels/langbot/bots",
    "POST /channels/langbot/bots",
    "GET /channels/langbot/bots/:botUuid",
    "PATCH /channels/langbot/bots/:botUuid",
    "DELETE /channels/langbot/bots/:botUuid",
    "POST /channels/langbot/bots/:botUuid/send",
    "GET /channels/langbot/routes",
    "POST /channels/langbot/routes",
    "PATCH /channels/langbot/routes/:id",
    "DELETE /channels/langbot/routes/:id",
    "GET /channels/langbot/conversations",
    // machine（`/file-events` 是 WS 升级，method 记为 WS）
    "GET /environments/:id/file-editing-capabilities",
    "POST /environments/:id/office-edit-sessions",
    "GET /office-edit-sessions/:id",
    "POST /office-edit-sessions/:id/save",
    "POST /office-edit-sessions/:id/overwrite",
    "POST /office-edit-sessions/:id/close",
    "DELETE /office-edit-sessions/:id",
    "GET /environments/:id/fs/tree",
    "GET /environments/:id/fs",
    "GET /environments/:id/fs/*",
    "POST /environments/:id/fs/*",
    "PUT /environments/:id/fs/*",
    "DELETE /environments/:id/fs/*",
    "POST /environments/:id/fs/mkdir",
    "POST /environments/:id/fs/rename",
    "DELETE /environments/:id/fs/batch",
    "GET /environments/:id/fs/download-zip",
    "GET /environments/:id/file-transfer-policy",
    "POST /environments/:id/file-uploads",
    "POST /environments/:id/file-uploads/:uploadId/complete",
    "POST /environments/:id/file-downloads",
    "WS /file-events/",
    "POST /registry/machines",
    "GET /registry/machines",
    "GET /registry/machines/:id",
    "PATCH /registry/machines/:id",
    "DELETE /registry/machines/:id",
    "GET /registry/machines/:id/events",
    "GET /registry/acp-runtime.js",
    "GET /registry/acp-runtime/:platform",
    "GET /registry/machines/:id/connection-parameters",
    // model-management
    "GET /model-gateway/:providerId/usage",
    "GET /agents/:environmentId/sessions/:sessionId/peri-tasks/:taskId/detail",
    // prod-view
    "GET /prod-views/:id/load",
    // task
    "GET /tasks/v2",
    "POST /tasks/v2",
    "GET /tasks/v2/:id",
    "PUT /tasks/v2/:id",
    "DELETE /tasks/v2/:id",
    "POST /tasks/v2/:id/toggle",
    "POST /tasks/v2/:id/trigger",
    "GET /tasks/v2/:id/logs",
    "DELETE /tasks/v2/:id/logs",
    // trace
    "GET /agents/:environmentId/sessions/:sessionId/traces",
    "GET /agents/:environmentId/sessions/:sessionId/traces/:traceId/observations",
    "GET /agents/:environmentId/sessions/:sessionId/traces/:traceId/observations/:observationId",
    // workflow
    "GET /workflow-defs",
    "GET /workflow-defs/recoverable",
    "POST /workflow-defs/recover",
    "PUT /workflow-defs/:id/draft",
    "POST /workflow-defs/:id/publish",
    "GET /workflow-defs/:id/versions",
    "GET /workflow-defs/:id/versions/:version",
    "POST /workflow-defs/:id/versions/:version/set-latest",
    "POST /workflow-defs/:id/versions/:version/restore",
    "GET /workflow-defs/:id/params",
    "POST /workflow-defs/:id/triggers",
    "GET /workflow-defs/:id/triggers",
    "DELETE /workflow-defs/:id/triggers/:triggerId",
    "POST /workflow-defs/:id/triggers/:triggerId/regenerate",
    "POST /workflow-defs/:id/triggers/:triggerId/enable",
    "POST /workflow-defs/:id/triggers/:triggerId/disable",
    "GET /workflow-defs/:id",
    "PATCH /workflow-defs/:id",
    "DELETE /workflow-defs/:id",
    "POST /workflow-defs",
    "GET /workflow-custom-tools",
    "POST /workflow-engine",
    "GET /workflow/:workflowId/events",
    "GET /workflow-runs",
    "POST /workflow-runs",
    "POST /workflow-runs/dry",
    "POST /workflow-runs/:runId/cancel",
    "POST /workflow-runs/:runId/approve",
    "GET /workflow-runs/:runId",
    "GET /workflow-runs/:runId/events",
    "GET /workflow-runs/:runId/nodes/:nodeId/output",
    "GET /workflow-runs/:runId/approvals",
    "POST /workflow-runs/:runId/recover",
    "POST /workflow-runs/:runId/rerun",
    // workflow-v2（上游画布桥接的控制台面；画布透传面与静态反代在 app 槽）
    "GET /workflow-v2/platform-account",
    "POST /workflow-v2/platform-account/login",
    "GET /workflow-v2/org-app",
    "POST /workflow-v2/org-app",
    "POST /workflow-v2/org-app/rebind",
    "GET /workflow-v2/workflows",
    "POST /workflow-v2/workflows",
    "PATCH /workflow-v2/workflows/:id",
    "DELETE /workflow-v2/workflows/:id",
    "GET /workflow-v2/workflows/:id/publish-records",
    // 运行日志是页面级读路径（不挂在单个 workflow 上），挂载位置与声明序在发布路由之后、票据之前。
    "GET /workflow-v2/run-records",
    "GET /workflow-v2/run-records/:executeId/io",
    "POST /workflow-v2/iframe-code",
  ]);
  expect(slottedRoutes(WEB_CONFIG_SLOT)).toEqual([
    // mcp
    "GET /config/mcp",
    "POST /config/mcp",
    "POST /config/mcp/test-url",
    "GET /config/mcp/:id",
    "PATCH /config/mcp/:id",
    "DELETE /config/mcp/:id",
    "POST /config/mcp/:id/test",
    "POST /config/mcp/:id/inspect",
    "GET /config/mcp/:id/tools",
    // skill
    "GET /config/skills",
    "GET /config/skills/:id",
    "GET /config/skills/:id/download",
    "POST /config/skills",
    "PATCH /config/skills/:id",
    "PATCH /config/skills/:id/access",
    "DELETE /config/skills/:id",
    "POST /config/skills/upload",
    // agent-config
    "GET /config/agents/templates",
    "GET /config/agents",
    "POST /config/agents",
    "POST /config/agents/default",
    "GET /config/agents/:id",
    "PATCH /config/agents/:id",
    "DELETE /config/agents/:id",
    "PUT /config/agents/:id/pin",
    "DELETE /config/agents/:id/pin",
    "POST /config/agents/:id/restart",
    // model-management
    "GET /config/models",
    "PUT /config/models",
    "POST /config/models/refresh",
    "GET /config/providers",
    "POST /config/providers",
    "POST /config/providers/probe-models",
    "GET /config/providers/:providerId",
    "PATCH /config/providers/:providerId",
    "DELETE /config/providers/:providerId",
    "POST /config/providers/:providerId/fetch-models",
    "POST /config/providers/:providerId/models",
    "PATCH /config/providers/:providerId/models/:id",
    "DELETE /config/providers/:providerId/models/:id",
    "POST /config/providers/:providerId/models/:id/test",
    // plugin-market（浏览面：只有两条读路由；发布 / 下架 / 恢复是平台管理动作，挂在 `api` 槽）
    "GET /config/plugin-market/packages",
    "GET /config/plugin-market/packages/:slug",
    // prod-view
    "GET /config/prod-views",
    "GET /config/prod-views/:id",
    "POST /config/prod-views",
    "PUT /config/prod-views/:id",
    "DELETE /config/prod-views/:id",
    // sandbox
    "GET /config/sandbox-pools",
  ]);
  expect(slottedRoutes(API_SLOT)).toEqual([
    // identity
    "GET /api/system/users",
    "DELETE /api/system/users/:id",
    "POST /api/system/users/reset-password",
    "POST /api/system/users",
    "GET /api/system/users/:id",
    "GET /api/system/users/:id/api-keys",
    "GET /api/system/users/:id/organizations",
    "DELETE /api/system/organizations/:id",
    "GET /api/system/organizations",
    "POST /api/system/organizations",
    "DELETE /api/system/api-keys/:id",
    "GET /api/system/organizations/:id",
    "POST /api/system/organizations/:id/members",
    "POST /api/system/api-keys",
    // agent-runtime
    "GET /api/system/agent-concurrency",
    "PATCH /api/system/agent-concurrency",
    "GET /api/system/agent-concurrency/user-candidates",
    "GET /api/system/agent-concurrency/users",
    "GET /api/system/agent-concurrency/users/:userId",
    "PUT /api/system/agent-concurrency/users/:userId",
    "DELETE /api/system/agent-concurrency/users/:userId",
    "POST /api/v1/agents/:id/instances/connect",
    "GET /api/v1/agents/:id/instances",
    "GET /api/v1/instances/:id",
    "POST /api/v1/instances/:id/stop",
    "POST /api/v1/instances/:id/restart",
    "POST /api/v1/agents/:id/environments",
    "POST /api/v1/environments/:environmentId/renew",
    "POST /api/v1/chat/completions",
    // knowledge
    "GET /api/v1/knowledge-bases",
    // mcp
    "GET /api/v1/mcp-servers",
    "GET /api/v1/mcp-servers/:id",
    "POST /api/v1/mcp-servers",
    "PATCH /api/v1/mcp-servers/:id",
    "DELETE /api/v1/mcp-servers/:id",
    // skill
    "GET /api/v1/skills",
    "GET /api/v1/skills/:id",
    "POST /api/v1/skills",
    "PATCH /api/v1/skills/:id",
    "DELETE /api/v1/skills/:id",
    // agent-config
    "GET /api/v1/agents",
    "GET /api/v1/agents/:id",
    "POST /api/v1/agents",
    "PATCH /api/v1/agents/:id",
    "DELETE /api/v1/agents/:id",
    "GET /api/v1/agents/:id/environment-policy",
    "PUT /api/v1/agents/:id/environment-policy",
    "DELETE /api/v1/agents/:id/environment-policy",
    // channel 系统管理入口沿用独立认证。
    "GET /api/system/channels/",
    // machine
    "GET /api/v1/environments/:environmentId/workspace/files",
    "GET /api/v1/environments/:environmentId/workspace/files/download",
    "POST /api/v1/environments/:environmentId/workspace/files",
    // model-management
    "GET /api/v1/providers",
    "GET /api/v1/providers/:providerId",
    "POST /api/v1/providers",
    "PATCH /api/v1/providers/:providerId",
    "DELETE /api/v1/providers/:providerId",
    "GET /api/v1/providers/:providerId/models",
    "GET /api/v1/providers/:providerId/models/:id",
    "POST /api/v1/providers/:providerId/models",
    "PATCH /api/v1/providers/:providerId/models/:id",
    "DELETE /api/v1/providers/:providerId/models/:id",
    "GET /api/system/model-gateway/config",
    "GET /api/system/model-gateway/keys",
    "POST /api/system/model-gateway/keys/actions/remove",
    "GET /api/system/model-gateway/models/status",
    "POST /api/system/model-gateway/budgets/actions/bulk-reset",
    "POST /api/system/model-gateway/models/actions/sync",
    "PUT /api/system/model-gateway/budgets/:userId",
    "GET /api/system/model-gateway/budgets",
    "POST /api/system/model-gateway/budgets/actions/bulk-update",
    "GET /api/system/model-gateway/subjects/users",
    "GET /api/system/model-gateway/subjects/agents",
    "GET /api/system/model-gateway/usage",
    // observer
    "GET /api/system/observer/acp-link",
    "GET /api/system/logs/",
    "GET /api/system/logs/search",
    "GET /api/system/logs/download",
    "GET /api/system/people-tree/",
    // plugin-market（管理面；浏览面是 web-config 槽的两条读路由）
    "GET /api/system/plugin-market/packages",
    "GET /api/system/plugin-market/packages/:slug",
    "POST /api/system/plugin-market/publish/preview",
    "POST /api/system/plugin-market/publish",
    "POST /api/system/plugin-market/unpublish",
    "POST /api/system/plugin-market/restore",
    // sandbox
    "GET /api/system/sandbox-pools",
    "POST /api/system/sandbox-pools",
    "GET /api/system/sandbox-pools/:poolId",
    "PUT /api/system/sandbox-pools/:poolId",
    "DELETE /api/system/sandbox-pools/:poolId",
    "GET /api/system/sandbox-instances",
    "GET /api/system/sandbox-instances/:instanceId",
    "PUT /api/system/sandbox-instances/:instanceId",
    "DELETE /api/system/sandbox-instances/:instanceId",
    "POST /api/system/sandbox-instances/rebuild",
    "GET /api/system/sandbox-cluster/pools",
    "POST /api/system/sandbox-cluster/pools",
    "GET /api/system/sandbox-cluster/pools/:poolId",
    "PUT /api/system/sandbox-cluster/pools/:poolId",
    "DELETE /api/system/sandbox-cluster/pools/:poolId",
    "GET /api/system/sandbox-cluster/servers",
    "POST /api/system/sandbox-cluster/servers",
    "GET /api/system/sandbox-cluster/servers/:serverId",
    "PUT /api/system/sandbox-cluster/servers/:serverId",
    "DELETE /api/system/sandbox-cluster/servers/:serverId",
    "POST /api/system/sandbox-cluster/servers/:serverId/health-check",
    "PUT /api/system/sandbox-cluster/servers/:serverId/tunnel",
    "GET /api/system/sandbox-cluster/servers/:serverId/tunnel/frpc.toml",
    "GET /api/system/sandbox-server/servers/:serverId/sandboxes",
    "GET /api/system/sandbox-server/servers/:serverId/sandboxes/:sandboxId",
    "GET /api/system/sandbox-server/servers/:serverId/sandboxes/:sandboxId/diagnostics",
    "POST /api/system/sandbox-server/servers/:serverId/sandboxes/:sandboxId/commands",
    // workflow
    "POST /api/v1/workflows/:workflowId/execute",
    // workflow-v2（对外触发面；控制台面在 web 槽，画布透传面与静态反代在 app 槽）
    "POST /api/v1/workflow-v2/workflows/:id/run",
  ]);
  expect(slottedRoutes(APP_SLOT)).toEqual([
    // agent-runtime（`/acp` 下四条是 WS 升级，method 记为 WS）
    "GET /acp/agents",
    "WS /acp/ws",
    "WS /acp/file-ws",
    "WS /acp/yjs/:agentId",
    "WS /acp/relay/:agentId",
    // mcp
    "ALL /mcp/knowledge",
    // skill
    "GET /skills/:name/download",
    // agent-config（站点代理；`/app-*` 兜底见末尾）
    "ALL /web/site/deploy/:appId",
    "ALL /web/site/deploy/:appId/*",
    // channel（入站 Webhook 与 IM 连接 token 认证的 MCP 面：都不走会话守卫，挂在 app 槽）
    "POST /hooks/langbot/:channelId",
    "POST /mcp/im",
    // machine：提供方协议独立于浏览器会话认证。
    "GET /office/documents/:token",
    "POST /office/callbacks/:token",
    // workflow
    "ALL /workflow-ui/",
    "ALL /workflow-ui/:path",
    "POST /hooks/:publicHash",
    // workflow-v2：`bff/` 先于静态反代（冻结 §2.1），否则通配的静态面会吞掉 BFF 端点
    "POST /workflow-canvas/bff/session/exchange",
    "POST /workflow-canvas/bff/session/refresh",
    "POST /workflow-canvas/bff/session/revoke",
    "ALL /workflow-canvas/bff/*",
    "ALL /workflow-canvas/",
    "ALL /workflow-canvas/storage/*",
    "ALL /workflow-canvas/*",
    // agent-config 兜底（`order: 100`，必须在所有具体路由之后）
    "ALL /*",
  ]);
});
