import { getAgentConfigConfig } from "../config";
import { systemConfigRepository } from "../repositories/system-config";
import { testGenerationConnection } from "../services/agent-generation";
import { createGenerationSettings, GENERATION_KEYS, type GenerationInput } from "../services/generation-config";

/** 系统守卫保护管理操作。正式生成只取单次上游凭据，不对用户暴露配置。 */
export function createSystemGenerationFacade(
  store = systemConfigRepository(GENERATION_KEYS),
  deployment = getAgentConfigConfig,
) {
  function settings() {
    return createGenerationSettings(deployment());
  }
  return {
    async get() {
      return settings().view(await store.read());
    },
    async save(input: GenerationInput) {
      const config = settings();
      const saved = await store.replace((current) => config.encode(input, current));
      return config.view(saved);
    },
    async test(input: GenerationInput, signal?: AbortSignal) {
      const credentials = settings().candidate(input, input.apiKey ? {} : await store.read());
      await testGenerationConnection(credentials, signal);
      return { ok: true as const };
    },
    async resolve() {
      return settings().resolve(await store.read());
    },
  };
}

/** 只共享无状态编排，配置快照按请求读取。 */
export const systemGenerationFacade = createSystemGenerationFacade();
