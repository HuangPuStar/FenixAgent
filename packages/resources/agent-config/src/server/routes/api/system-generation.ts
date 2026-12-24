import { ApiSystemErrorResponseSchema } from "@fenix/platform-sdk";
import Elysia, { type AnyElysia } from "elysia";
import { z } from "zod/v4";
import { systemGenerationFacade } from "../../facades/system-generation-facade";
import { generationFailure } from "../../services/generation-error";

const input = z.strictObject({ baseUrl: z.string(), model: z.string(), apiKey: z.string().optional() });
const view = z.object({
  source: z.enum(["database", "environment", "none"]),
  configured: z.boolean(),
  hasApiKey: z.boolean(),
  baseUrl: z.string(),
  model: z.string(),
  encryptionReady: z.boolean(),
});
const errors = {
  400: ApiSystemErrorResponseSchema,
  401: ApiSystemErrorResponseSchema,
  422: ApiSystemErrorResponseSchema,
  429: ApiSystemErrorResponseSchema,
  502: ApiSystemErrorResponseSchema,
  503: ApiSystemErrorResponseSchema,
  504: ApiSystemErrorResponseSchema,
};
const common = {
  systemApiKeyAuth: true as const,
  headers: z.object({ authorization: z.string().optional() }),
  params: z.object({}).optional(),
  query: z.object({}),
  response: { 200: z.object({ success: z.literal(true), data: view }), ...errors },
};

async function execute<T>(stage: string, action: () => Promise<T>) {
  try {
    return { success: true as const, data: await action() };
  } catch (cause) {
    const { status, code, message } = generationFailure(cause, stage);
    return Response.json({ error: { code, message } }, { status });
  }
}

/** 系统凭据守卫独立于普通用户会话，客户端不能传入任意配置键。 */
export function createSystemGenerationRoutes(
  deps: { systemApiGuardPlugin: AnyElysia },
  facade: Pick<typeof systemGenerationFacade, "get" | "save" | "test"> = systemGenerationFacade,
) {
  return new Elysia({ name: "api-system-generation", prefix: "/api/system/config/agent-generation" })
    .use(deps.systemApiGuardPlugin)
    .onError(({ code }) => {
      // Elysia 默认的校验详情可能包含整个请求体。
      if (code === "VALIDATION" || code === "PARSE")
        return Response.json(
          { error: { code: "INVALID_CONFIG", message: "Invalid generation settings" } },
          { status: 400 },
        );
    })
    .get(
      "",
      ({ set }) => {
        set.headers["Cache-Control"] = "no-store";
        return execute("read", () => facade.get());
      },
      { ...common, detail: { tags: ["System"], summary: "读取智能生成配置状态" } },
    )
    .put("", ({ body }) => execute("save", () => facade.save(body)), {
      ...common,
      body: input,
      detail: { tags: ["System"], summary: "保存智能生成配置" },
    })
    .post("/test", ({ body, request }) => execute("test", () => facade.test(body, request.signal)), {
      ...common,
      body: input,
      response: { 200: z.object({ success: z.literal(true), data: z.object({ ok: z.literal(true) }) }), ...errors },
      detail: { tags: ["System"], summary: "测试智能生成连接" },
    });
}
