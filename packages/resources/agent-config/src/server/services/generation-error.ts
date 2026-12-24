import { error as logError } from "@fenix/logger";

const failures = {
  NOT_CONFIGURED: [503, "Agent generation model is not configured"],
  CONFIG_ERROR: [503, "Generation settings are unavailable"],
  INVALID_CONFIG: [400, "Invalid generation settings"],
  API_KEY_REQUIRED: [400, "Enter an API key for this endpoint"],
  ENCRYPTION_UNAVAILABLE: [503, "System configuration encryption is unavailable"],
  AUTH_ERROR: [502, "Model authentication failed"],
  RATE_LIMIT: [429, "Model rate limit exceeded"],
  CONNECTION_ERROR: [502, "Model connection failed"],
  TIMEOUT: [504, "Model request timed out"],
  API_ERROR: [502, "Model request failed"],
  PARSE_ERROR: [422, "Failed to parse AI response"],
} as const;

/** 上游可能把凭据拼进错误正文，只允许映射后的分类跨越协议边界。 */
export class GenerationError extends Error {
  constructor(
    readonly code: keyof typeof failures,
    cause?: unknown,
  ) {
    super(code, { cause });
  }
}

/** 系统接口与用户接口共用错误分类，日志只保留诊断所需的阶段和状态。 */
export function generationFailure(cause: unknown, stage: string) {
  const code = cause instanceof GenerationError ? cause.code : "CONFIG_ERROR";
  const [status, message] = failures[code];
  if (status !== 400) logError("Agent generation failed", { stage, code, status });
  return { status, code, message };
}
