# 侧栏智能体个人置顶实现计划

> **面向 AI 代理的工作者** 使用 superpowers:subagent-driven-development 逐任务实现并按规格、代码质量两阶段检查。

**目标** 让用户按组织置顶多个可见智能体，保持实例状态和其他页面顺序。

**架构** agent-config 持有偏好表和授权编排，Web 列表批量附加时间，侧栏独立排序。AgentTree 只处理显示和操作回调。

**技术栈** Bun、Drizzle、PostgreSQL、Elysia、React、ahooks。

---

路径以 `packages/resources/agent-config/` 为基准。行为和字段见[设计](./2026-12-16-agent-sidebar-pin-design.md)。

### 1. 存储与迁移

- [x] 在 `src/__tests__/agent-config-schema.test.ts` 核对表、唯一键和外键，运行 `bun test packages/resources/agent-config/src/__tests__/agent-config-schema.test.ts` 验证缺表会失败。
- [x] 在 `db/schema.ts` 声明偏好和时间列。唯一范围如下。

```ts
uniqueIndex("idx_agent_config_user_preference_subject").on(table.organizationId, table.userId, table.agentConfigId)
```

- [x] 用 `bun run db:generate --name agent-config-user-preference` 生成并审查仅新增偏好表的 DDL，执行 `bun run db:migrate` 后复测。无需回填。

### 2. 查询与操作

- [x] 在 `src/__tests__/` 先测 GET、PUT、DELETE，复现新路由缺失。重点检查当前用户和组织、只读共享、无权限、重复操作。
- [x] 修改 `src/server/facades/agent-config-facade.ts`、`src/server/repositories/agent-config-resource.ts`、`src/server/routes/web/config/{agents,agent-route-support}.ts` 和测试替身。Facade 经 read 校验，批量读取可见项并转换时间，写入保持首次置顶时间，取消只清空该列。

```ts
expect((await request("PUT")).status).toBe(200);
expect((await request("DELETE")).status).toBe(200);
```

- [x] 运行 `bun test packages/resources/agent-config/src/__tests__/ --isolate`，检查协议与授权回归。

### 3. 侧栏与集成验证

- [x] 在 `web/__tests__/` 先验证点击、排序、失败、竞态与切换身份，再接入 `web/api/agents.ts`、`web/hooks/use-agent-sidebar-tree.ts`、`web/components/agent-panel/agent-sidebar-tree.tsx`。
- [x] 通过 `packages/web-runtime/web/contexts/org-session.tsx` 提供的 `orgSessionHeaders()` 把置顶读写绑定到当前标签页的组织。在仓库根目录下的 `packages/ui-components/web/agent-tree/{agent-tree.tsx,agent-tree-model.ts}` 和 `packages/ui-components/web/i18n/locales/{zh,en}/uiComponents.json` 添加可聚焦的图钉与翻译。请求成功用返回时间排序，取消后恢复列表顺序。

```ts
agentApi.setPinned(id, pinned, { headers: orgSessionHeaders(orgId), signal: controller.signal })
```

- [x] 运行 `bun test packages/resources/agent-config/web/__tests__/ --isolate`，检查无重复请求和过期响应覆盖。更新 `docs/arch/14-user-org.md`，运行 `bun run fastcheck`、`bun run build:web`、`bun run docs:build`、`bun run precheck` 并核对退出状态。
