import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod/v4";
import { DEFAULT_GENERATION_URL, normalizeBaseUrl } from "../../generation-endpoint";
import type { AgentConfigModuleConfig } from "../config";
import { GenerationError } from "./generation-error";

const API_KEY_NAME = "agent_generation.api_key";
const BASE_URL_NAME = "agent_generation.base_url";
const MODEL_NAME = "agent_generation.model";
/** 所有读取和加锁遵循固定的键集合。 */
export const GENERATION_KEYS = [API_KEY_NAME, BASE_URL_NAME, MODEL_NAME] as const;
type Rows = Readonly<Record<string, string>>;
type Deployment = Pick<AgentConfigModuleConfig, "legacyGeneration" | "systemConfigEncryptionKey">;
const secret = z
  .string()
  .trim()
  .min(1)
  .max(8192)
  .regex(/^[!-~]+$/);
const form = z.strictObject({
  baseUrl: z.string().trim().max(2048),
  model: z.string().trim().min(1).max(512),
  apiKey: secret.optional(),
});
/** 保存和试连共用的输入。缺省密钥表示请求复用原地址下的密钥。 */
export type GenerationInput = z.infer<typeof form>;
/** 仅限服务端单次调用使用。 */
export type GenerationCredentials = Required<GenerationInput>;

function normalize(input: GenerationInput) {
  const parsed = form.safeParse(input);
  if (!parsed.success) throw new GenerationError("INVALID_CONFIG");
  const baseUrl = normalizeBaseUrl(parsed.data.baseUrl);
  if (baseUrl === null) throw new GenerationError("INVALID_CONFIG");
  return { ...parsed.data, baseUrl };
}

// 端点参与认证，防止只修改数据库中的地址就能把原密钥带往另一台服务器。
function seal(key: Buffer, baseUrl: string, value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(baseUrl));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64")}`;
}
function unseal(key: Buffer, baseUrl: string, value: string) {
  if (!value.startsWith("v1.")) throw new GenerationError("CONFIG_ERROR");
  const bytes = Buffer.from(value.slice(3), "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(baseUrl));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
}

/** 解析单次请求的配置。任何后台记录存在时都不得从环境补齐单个字段。 */
export function createGenerationSettings(deployment: Deployment) {
  const legacy = deployment.legacyGeneration;
  const key = deployment.systemConfigEncryptionKey ? Buffer.from(deployment.systemConfigEncryptionKey, "utf8") : null;
  const encryptionReady = key?.length === 32;

  function stored(rows: Rows): GenerationCredentials {
    if (!key || !encryptionReady) throw new GenerationError("ENCRYPTION_UNAVAILABLE");
    try {
      const baseUrl = rows[BASE_URL_NAME];
      const apiKey = unseal(key, baseUrl, rows[API_KEY_NAME]);
      return { ...normalize({ baseUrl, model: rows[MODEL_NAME], apiKey }), apiKey };
    } catch (cause) {
      throw new GenerationError("CONFIG_ERROR", cause);
    }
  }
  function read(rows: Rows): GenerationCredentials {
    if (Object.keys(rows).length) return stored(rows);
    if (!legacy?.apiKey?.trim() || !legacy.model?.trim()) throw new GenerationError("NOT_CONFIGURED");
    try {
      const normalized = normalize({ apiKey: legacy.apiKey, model: legacy.model, baseUrl: legacy.baseUrl ?? "" });
      return { ...normalized, apiKey: legacy.apiKey.trim() };
    } catch (cause) {
      throw new GenerationError("NOT_CONFIGURED", cause);
    }
  }
  function view(rows: Rows) {
    const database = Object.keys(rows).length > 0;
    try {
      const { baseUrl, model } = read(rows);
      return {
        source: database ? ("database" as const) : ("environment" as const),
        configured: true,
        hasApiKey: true,
        baseUrl,
        model,
        encryptionReady,
      };
    } catch (cause) {
      if (!(cause instanceof GenerationError)) throw cause;
      // 损坏记录仍需允许管理员用一整组新配置修复。
      return {
        source: database ? ("database" as const) : ("none" as const),
        configured: false,
        hasApiKey: false,
        baseUrl: "",
        model: "",
        encryptionReady,
      };
    }
  }
  function candidate(input: GenerationInput, rows: Rows): GenerationCredentials {
    const normalized = normalize(input);
    if (normalized.apiKey) return { ...normalized, apiKey: normalized.apiKey };
    if (!Object.keys(rows).length) throw new GenerationError("API_KEY_REQUIRED");
    const current = stored(rows);
    if (current.baseUrl !== normalized.baseUrl) throw new GenerationError("API_KEY_REQUIRED");
    return { ...normalized, apiKey: current.apiKey };
  }
  function encode(input: GenerationInput, rows: Rows) {
    if (!key || !encryptionReady) throw new GenerationError("ENCRYPTION_UNAVAILABLE");
    const { apiKey, baseUrl, model } = candidate(input, rows);
    return { [API_KEY_NAME]: seal(key, baseUrl, apiKey), [BASE_URL_NAME]: baseUrl, [MODEL_NAME]: model };
  }
  return {
    view,
    encode,
    candidate,
    resolve(rows: Rows) {
      const current = read(rows);
      return { ...current, baseUrl: current.baseUrl === "" ? DEFAULT_GENERATION_URL : current.baseUrl };
    },
  };
}
