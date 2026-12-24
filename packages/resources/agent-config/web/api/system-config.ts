import { request, unwrap } from "@fenix/web-runtime/api/request";
import { getAdminKey } from "@fenix/web-runtime/lib/admin-key";

/** 管理端只能读取密钥的配置状态。 */
export interface GenerationConfigView {
  source: "database" | "environment" | "none";
  configured: boolean;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  encryptionReady: boolean;
}

/** 仅在原地址保留后台密钥时省略 apiKey。 */
interface GenerationConfigInput {
  baseUrl: string;
  model: string;
  apiKey?: string;
}

const path = "/api/system/config/agent-generation";
const auth = (signal: AbortSignal) => ({ bearerToken: getAdminKey() ?? undefined, signal, redirect: "error" as const });

/** 用当前标签页的系统凭据管理全平台智能生成配置。 */
export const systemConfigApi = {
  read: (signal: AbortSignal) => unwrap(request<GenerationConfigView>(path, { ...auth(signal), cache: "no-store" })),
  save: (body: GenerationConfigInput, signal: AbortSignal) =>
    unwrap(request<GenerationConfigView>(path, { ...auth(signal), method: "PUT", body })),
  test: (body: GenerationConfigInput, signal: AbortSignal) =>
    unwrap(request<{ ok: true }>(`${path}/test`, { ...auth(signal), method: "POST", body, timeout: 40_000 })),
};
