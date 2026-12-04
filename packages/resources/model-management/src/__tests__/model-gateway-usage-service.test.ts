import { describe, expect, test } from "bun:test";
import { createLiteLlmAdapter } from "@fenix/model-gateway-litellm";
import type { ModelGatewayAdapter } from "@fenix/model-gateway-sdk";
import { createModelGatewayUsageService } from "@fenix/model-management/server";

function createAdapter(): ModelGatewayAdapter {
  return {
    type: "litellm",
    checkHealth: async () => ({ status: "healthy" }),
    listModels: async () => [],
    ensureUser: async () => ({ externalId: "user" }),
    getUserBudget: async () => ({
      maxBudgetUsd: null,
      duration: null,
      spendUsd: 0,
      resetAt: null,
    }),
    listUserBudgets: async () => [],
    updateUserBudget: async () => ({
      maxBudgetUsd: 10,
      duration: null,
      spendUsd: 0,
      resetAt: null,
    }),
    createCredential: async () => ({ externalId: "key", secret: "secret" }),
    blockCredential: async () => {},
    queryUsage: async () => ({
      totalSpendUsd: 999,
      records: [
        {
          date: "2026-08-01",
          modelId: "gpt",
          externalCredentialId: "key-1",
          spendUsd: 2,
          promptTokens: 10,
          completionTokens: 5,
          requests: 1,
        },
        {
          date: "2026-08-01",
          modelId: "other",
          externalCredentialId: "key-1",
          spendUsd: 3,
          promptTokens: 20,
          completionTokens: 5,
          requests: 2,
        },
      ],
    }),
  };
}

function createKeyScopedAdapter(calls: string[]): ModelGatewayAdapter {
  return {
    ...createAdapter(),
    queryUsage: async (query) => {
      calls.push(query.externalCredentialId ?? "global");
      return {
        totalSpendUsd: 1,
        records: [
          {
            date: "2026-08-01",
            modelId: "gpt",
            spendUsd: 1,
            promptTokens: 2,
            completionTokens: 3,
            requests: 1,
          },
        ],
      };
    },
  };
}

describe("model gateway usage service", () => {
  // 默认查询只返回原始记录和轻量摘要，避免概览页构造不需要的多维聚合数组。
  test("默认查询不返回多维聚合结果", async () => {
    const service = createModelGatewayUsageService({
      adapter: createAdapter(),
      listCredentialMappings: async () => [
        {
          externalCredentialId: "key-1",
          organizationId: "org-1",
          organizationName: "研发部",
          userId: "user-1",
          userName: "测试用户",
          userEmail: "test@example.com",
          agentConfigId: "agent-1",
          agentName: "代码助手",
        },
      ],
    });

    const result = await service.queryUsage({
      gatewayProviderId: "gateway-1",
      startAt: "2026-08-01",
      endAt: "2026-08-02",
    });

    expect(result.totalSpendUsd).toBe(5);
    expect(result.records).toHaveLength(2);
    expect(result.activeUserCount).toBe(1);
    expect(result).not.toHaveProperty("byModel");
    expect(result).not.toHaveProperty("byOrganization");
    expect(result).not.toHaveProperty("byUser");
    expect(result).not.toHaveProperty("byAgent");
  });

  test("按模型筛选并按消耗金额降序返回聚合明细", async () => {
    const service = createModelGatewayUsageService({
      adapter: createAdapter(),
      listCredentialMappings: async () => [
        {
          externalCredentialId: "key-1",
          organizationId: "org-1",
          organizationName: "研发部",
          userId: "user-1",
          userName: "测试用户",
          userEmail: "test@example.com",
          agentConfigId: "agent-1",
          agentName: "代码助手",
        },
      ],
    });

    const result = await service.queryUsage({
      gatewayProviderId: "gateway-1",
      startAt: "2026-08-01",
      endAt: "2026-08-02",
      organizationId: "org-1",
      agentConfigId: "agent-1",
      includeBreakdowns: true,
    });

    expect(result.totalSpendUsd).toBe(5);
    expect(result.byModel).toEqual([
      {
        modelId: "other",
        spendUsd: 3,
        requests: 2,
        promptTokens: 20,
        completionTokens: 5,
      },
      {
        modelId: "gpt",
        spendUsd: 2,
        requests: 1,
        promptTokens: 10,
        completionTokens: 5,
      },
    ]);
    expect(result.byAgent).toEqual([
      { agentConfigId: "agent-1", organizationName: "研发部", agentName: "代码助手", spendUsd: 5, requests: 3 },
    ]);
    expect(result.byOrganization).toEqual([
      { organizationId: "org-1", organizationName: "研发部", spendUsd: 5, requests: 3 },
    ]);
    expect(result.byUser).toEqual([
      { userId: "user-1", userName: "测试用户", userEmail: "test@example.com", spendUsd: 5, requests: 3 },
    ]);
  });

  // 日期范围使用首尾包含的 UTC 自然日，且拒绝旧的 ISO 时间戳输入。
  test("拒绝超过 90 天、ISO 时间戳或倒序日期范围", async () => {
    const service = createModelGatewayUsageService({
      adapter: createAdapter(),
      listCredentialMappings: async () => [],
    });
    await expect(
      service.queryUsage({
        gatewayProviderId: "gateway",
        startAt: "2026-01-01",
        endAt: "2026-04-02",
      }),
    ).rejects.toThrow("90 days");
    await expect(
      service.queryUsage({
        gatewayProviderId: "gateway",
        startAt: "2026-08-02",
        endAt: "2026-08-01",
      }),
    ).rejects.toThrow("not be after");
    await expect(
      service.queryUsage({
        gatewayProviderId: "gateway",
        startAt: "2026-08-01T00:00:00.000Z",
        endAt: "2026-08-02T00:00:00.000Z",
      }),
    ).rejects.toThrow("YYYY-MM-DD");
  });

  // 当前 Provider 没有任何凭证映射时，不得查询或汇入 LiteLLM 实例上的其他 Key 用量。
  test("没有凭证映射时返回空聚合且不查询 LiteLLM", async () => {
    let queryCount = 0;
    const service = createModelGatewayUsageService({
      adapter: {
        ...createAdapter(),
        queryUsage: async () => {
          queryCount += 1;
          return {
            totalSpendUsd: 9,
            records: [],
          };
        },
      },
      listCredentialMappings: async () => [],
    });

    const result = await service.queryUsage({
      gatewayProviderId: "gateway-1",
      startAt: "2026-08-01",
      endAt: "2026-08-02",
      includeBreakdowns: true,
    });

    expect(queryCount).toBe(0);
    expect(result).toEqual({
      totalSpendUsd: 0,
      records: [],
      activeUserCount: 0,
      byModel: [],
      byOrganization: [],
      byUser: [],
      byAgent: [],
    });
  });

  test("LiteLLM 不返回 key 标识时按筛选映射逐 key 查询并归因", async () => {
    const calls: string[] = [];
    const service = createModelGatewayUsageService({
      adapter: createKeyScopedAdapter(calls),
      listCredentialMappings: async () => [
        {
          externalCredentialId: "key-1",
          organizationId: "org-1",
          userId: "user-1",
          agentConfigId: "agent-1",
        },
        {
          externalCredentialId: "key-2",
          organizationId: "org-2",
          userId: "user-2",
          agentConfigId: "agent-2",
        },
      ],
    });

    const result = await service.queryUsage({
      gatewayProviderId: "gateway-1",
      startAt: "2026-08-01",
      endAt: "2026-08-02",
      organizationId: "org-2",
      includeBreakdowns: true,
    });

    expect(calls).toEqual(["key-2"]);
    expect(result.totalSpendUsd).toBe(1);
    expect(result.byAgent).toEqual([
      { agentConfigId: "agent-2", organizationName: null, agentName: null, spendUsd: 1, requests: 1 },
    ]);
  });

  // 主体筛选保留逐 Key 查询时，每批最多并发三个请求，避免瞬间打满 LiteLLM。
  test("主体筛选按每批三个 Key 查询 LiteLLM", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const service = createModelGatewayUsageService({
      adapter: {
        ...createAdapter(),
        queryUsage: async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 1));
          inFlight -= 1;
          return {
            totalSpendUsd: 1,
            records: [
              {
                date: "2026-08-01",
                modelId: "gpt",
                spendUsd: 1,
                promptTokens: 1,
                completionTokens: 1,
                requests: 1,
              },
            ],
          };
        },
      },
      listCredentialMappings: async () =>
        Array.from({ length: 7 }, (_, index) => ({
          externalCredentialId: `key-${index}`,
          organizationId: "org-1",
          userId: `user-${index}`,
          agentConfigId: `agent-${index}`,
        })),
    });

    const result = await service.queryUsage({
      gatewayProviderId: "gateway-1",
      startAt: "2026-08-01",
      endAt: "2026-08-02",
      organizationId: "org-1",
    });

    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(result.totalSpendUsd).toBe(7);
  });

  // 验证 Adapter 已将网关返回的 Key 标识归一后，服务只按 Fenix 凭证 ID 过滤并归因。
  test("全局查询按 Adapter 归一后的 Key 过滤并归因", async () => {
    const service = createModelGatewayUsageService({
      adapter: {
        ...createAdapter(),
        queryUsage: async () => ({
          totalSpendUsd: 15,
          records: [
            {
              date: "2026-08-01",
              modelId: "gpt",
              externalCredentialId: "key-1",
              spendUsd: 2,
              promptTokens: 10,
              completionTokens: 5,
              requests: 1,
            },
            {
              date: "2026-08-01",
              modelId: "other",
              externalCredentialId: "hash:foreign-key",
              spendUsd: 13,
              promptTokens: 20,
              completionTokens: 5,
              requests: 2,
            },
          ],
        }),
      },
      listCredentialMappings: async () => [
        {
          externalCredentialId: "key-1",
          organizationId: "org-1",
          userId: "user-1",
          agentConfigId: "agent-1",
        },
      ],
    });

    const result = await service.queryUsage({
      gatewayProviderId: "gateway-1",
      startAt: "2026-08-01",
      endAt: "2026-08-02",
      includeBreakdowns: true,
    });

    expect(result.totalSpendUsd).toBe(2);
    expect(result.byUser).toEqual([{ userId: "user-1", userName: null, userEmail: null, spendUsd: 2, requests: 1 }]);
  });

  // 跑真实 Adapter 与归因服务，确保批量、组织和个人查询取全用量，并继续隔离其他来源的 Key。
  test("批量汇总与单用户查询金额一致且保留 Provider 隔离", async () => {
    const ownMetrics = [
      { spend: 6.06, prompt_tokens: 5000, completion_tokens: 500, api_requests: 50 },
      { spend: 3.09, prompt_tokens: 500, completion_tokens: 50, api_requests: 5 },
    ];
    const adapter = createLiteLlmAdapter({
      baseUrl: "http://litellm.test",
      adminKey: "master-key",
      managementUiUrl: "http://litellm.test/ui",
      timeoutMs: 1000,
      fetchImpl: async (input, init) => {
        const url = new URL(new Request(input, init).url);
        const complete = url.pathname === "/user/daily/activity/aggregated";
        const scoped = url.searchParams.has("api_key");
        const results = ownMetrics.slice(0, complete ? 2 : 1).map((metric, index) => ({
          date: index === 0 ? "2026-08-02" : "2026-08-01",
          breakdown: {
            models: {
              demo: {
                metrics: { ...metric, spend: metric.spend + (!scoped && index === 0 ? 2 : 0) },
                api_key_breakdown: {
                  "key-1": { metrics: metric },
                  ...(!scoped && index === 0
                    ? {
                        "foreign-key": {
                          metrics: { spend: 2, prompt_tokens: 0, completion_tokens: 0, api_requests: 1 },
                        },
                      }
                    : {}),
                },
              },
            },
          },
        }));
        return Response.json({
          results,
          metadata: {
            page: 1,
            total_pages: complete ? 1 : 2,
            has_more: !complete,
            total_spend: (complete ? 9.15 : 6.06) + (scoped ? 0 : 2),
          },
        });
      },
    });
    const service = createModelGatewayUsageService({
      adapter,
      listCredentialMappings: async () => [
        { externalCredentialId: "key-1", organizationId: "org-1", userId: "user-1", agentConfigId: "agent-1" },
      ],
    });
    const query = {
      gatewayProviderId: "gateway-1",
      startAt: "2026-08-01",
      endAt: "2026-08-02",
      includeBreakdowns: true,
    };
    const all = await service.queryUsage(query);
    const personal = await service.queryUsage({ ...query, userId: "user-1" });
    const organization = await service.queryUsage({ ...query, organizationId: "org-1" });

    expect(all.totalSpendUsd).toBeCloseTo(9.15);
    expect(personal.totalSpendUsd).toBeCloseTo(9.15);
    expect(organization.totalSpendUsd).toBeCloseTo(9.15);
    expect(all.byOrganization).toEqual(organization.byOrganization);
    expect(all.byUser).toEqual(personal.byUser);
    expect(all.byAgent?.[0]?.spendUsd).toBeCloseTo(9.15);
    expect(all.records.reduce((total, record) => total + record.requests, 0)).toBe(55);
    expect(all.activeUserCount).toBe(1);
  });
});
