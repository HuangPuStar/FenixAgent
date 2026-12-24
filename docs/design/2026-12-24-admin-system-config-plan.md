# 系统配置与智能生成实现计划

> 使用子代理驱动开发分工，按步骤核对规格与代码质量。按仓库约定不自动提交。

**目标**　让系统管理员安全切换一句话生成的模型，并兼容旧部署。

**架构**　agent-config 持有表、配置解析和系统路由。宿主装配系统守卫与已校验的部署变量。管理界面只消费脱敏视图，生成请求读取同一份配置快照。

**技术栈**　Bun、Drizzle、PostgreSQL、Elysia、Zod、OpenAI SDK、React、TanStack Router。

## 1. 管理端

- [x] 在 `apps/web/src/__tests__/admin-system-config.test.tsx` 验证加载重试、首次配置、换地址、测试与保存的行为。运行 `bun test apps/web/src/__tests__/admin-system-config.test.tsx`，先确认缺失实现，再验证交互通过。
- [x] 在 `packages/resources/agent-config/web/api/system-config.ts` 接入 GET、PUT 和 POST test。地址为 `/api/system/config/agent-generation`，复用系统认证。读写遵循以下数据约定。

```ts
type Form = { baseUrl: string; model: string; apiKey?: string };
type View = { source: "database" | "environment" | "none"; configured: boolean;
  baseUrl: string; model: string; hasApiKey: boolean; encryptionReady: boolean };
```

- [x] 在 `packages/resources/agent-config/web/pages/admin/AdminSystemConfigPage.tsx` 实现分组表单和安全反馈。在该包 `web/index.ts` 和 `web/i18n` 下导出页面并补齐文案。前后端从包内 `src/generation-endpoint.ts` 复用基址规则。在 `apps/web/src/routes/admin.tsx` 和 `apps/web/src/routes/admin/system-config.tsx` 增加入口。

## 2. 配置存储及部署

- [x] 在 `packages/resources/agent-config/src/__tests__/generation-config.test.ts` 验证整组读取、禁止回退、地址与密钥绑定和密文往返。运行 `bun test packages/resources/agent-config/src/__tests__/generation-config.test.ts` 观察失败。
- [x] 在 `packages/resources/agent-config/db/schema.ts` 按规格定义五列与唯一键。运行 `bun run db:generate --name agent-config-system-config`，核对只新增 system_config。在临时 PostgreSQL 运行 `bun run db:migrate` 并复跑检查幂等。
- [x] 在包内 `src/server/repositories/system-config.ts` 实现单次读取与事务写入。在 `src/server/services/generation-config.ts` 仅在零记录时读取旧配置。用隔离库执行 `src/__tests__/generation-config-postgres.test.ts`，覆盖并发首次写入、跨实例生效和失败回滚。
- [x] 修改 `packages/resources/agent-config/fenix.module.ts`、`apps/server/src/bootstrap/module-configs.ts` 与包内 `src/server/config.ts`，投影旧变量和独立部署密钥。更新两处环境模板、模块 README、`docs/arch/06-config.md`、`docs/operations/deployment.md`。

## 3. 协议与生成

- [x] 在 `apps/server/src/__tests__/api-system-generation.test.ts` 和包内 `src/__tests__/system-generation.test.ts` 覆盖系统认证、密钥隐藏、测试不写库、跨组织技能投影及上游错误脱敏，先运行 `bun test packages/resources/agent-config/src/__tests__/system-generation.test.ts` 确认缺失实现。
- [x] 在 `src/server/routes/api/system-generation.ts` 注册系统守卫和三个接口，由 `src/server/assembly.ts` 接入现有系统路由。Facade 解析状态，连接测试使用固定输入。
- [x] 修改包内 `src/server/facades/agent-authoring-facade.ts`、`src/server/services/agent-generation.ts` 和 `src/server/routes/web/agent-generation.ts`。去掉启动期判定，显式注入全部配置，禁止重定向和错误正文外泄。复跑两组测试。 通过请求头白名单隔离旧上游的认证信息，全程超时覆盖响应体读取。

## 4. 验证

- [x] 运行 `bun run build:web`、`bun run docs:build`、`bun run fastcheck`、`bun run precheck`，核对生成路由、迁移链、测试和工作区差异。验证用独立数据库和本地模拟上游，不向实际模型服务发送请求。
- [x] 将 `TEST_EXTERNAL_API_DATABASE_URL` 指向已迁移的测试库，运行 `bun test --isolate apps/server/src/__tests__/api-system-generation.test.ts packages/resources/agent-config/src/__tests__/generation-config-postgres.test.ts`。
- [x] 用 Chromium 加载生产构建，验证系统密钥解锁、旧配置提示、试连、保存和刷新后密钥不回显。
