import OpenAI from "openai";
import { z } from "zod/v4";
import { DEFAULT_GENERATION_URL } from "../../generation-endpoint";
import type { GenerationCredentials } from "./generation-config";
import { GenerationError } from "./generation-error";

/**
 * Agent 智能生成的领域服务。
 *
 * **不认识 actor**：候选 Skill 由 Facade 按主体可见范围算好后传入（`facades/agent-authoring-facade.ts`），
 * 本文件只负责提示词组装、LLM 调用与结果映射。
 */

/** Skill 条目（前端用 name + description 展示，用 id 提交） */
export interface SkillItem {
  id: string;
  name: string;
  description: string;
}

/**
 * 候选 Skill 投影：只有"当前主体可见"的那部分，由 Facade 从 Skill 的 Facade 取得。
 *
 * 与 `SkillItem` 同形但不合并：一个是生成的输入（可见范围），一个是生成的输出（推荐绑定项），
 * 让它们在类型上分开，改一侧时不会静默影响另一侧的语义。
 */
export interface VisibleSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

/** Agent 智能生成结果 */
export interface AgentGenerationResult {
  name: string;
  systemPrompt: string;
  skills: SkillItem[];
}

const generatedAgent = z.object({
  name: z.string().trim().min(1),
  systemPrompt: z.string().trim().min(1),
  skills: z.array(z.string()).default([]),
});

async function completeJson(
  credentials: GenerationCredentials,
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
  signal?: AbortSignal,
) {
  const { apiKey, baseUrl, model } = credentials;
  // SDK 的超时仅覆盖响应头，外层信号还要限制正文读取。
  const deadline = AbortSignal.timeout(30_000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const client = new OpenAI({
    apiKey,
    baseURL: baseUrl === "" ? DEFAULT_GENERATION_URL : baseUrl,
    timeout: 30_000,
    maxRetries: 0,
    organization: null,
    project: null,
    adminAPIKey: null,
    logLevel: "off",
    // SDK 默认合并 OPENAI_CUSTOM_HEADERS，不能让旧服务的凭据跟随管理端切换。
    fetch: (url, options) =>
      fetch(url, {
        ...options,
        redirect: "error",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
      }),
  });
  let content: string | null | undefined;
  try {
    const response = await client.chat.completions.create(
      { model, messages, response_format: { type: "json_object" } },
      { signal: requestSignal },
    );
    content = response?.choices?.[0]?.message?.content;
  } catch (cause) {
    if (deadline.aborted || cause instanceof OpenAI.APIConnectionTimeoutError)
      throw new GenerationError("TIMEOUT", cause);
    if (cause instanceof SyntaxError) throw new GenerationError("PARSE_ERROR", cause);
    if (cause instanceof OpenAI.APIConnectionError || cause instanceof OpenAI.APIUserAbortError)
      throw new GenerationError("CONNECTION_ERROR", cause);
    if (cause instanceof OpenAI.APIError) {
      if (cause.status === 401 || cause.status === 403) throw new GenerationError("AUTH_ERROR", cause);
      if (cause.status === 429) throw new GenerationError("RATE_LIMIT", cause);
    }
    throw new GenerationError("API_ERROR", cause);
  }
  if (typeof content !== "string" || !content) throw new GenerationError("PARSE_ERROR");
  try {
    return JSON.parse(content) as unknown;
  } catch (cause) {
    throw new GenerationError("PARSE_ERROR", cause);
  }
}

/** 探测与生成共用上游协议，只发送固定内容。 */
export async function testGenerationConnection(credentials: GenerationCredentials, signal?: AbortSignal) {
  const result = await completeJson(
    credentials,
    [{ role: "user", content: 'Reply with a JSON object: {"ok":true}' }],
    signal,
  );
  if (!z.record(z.string(), z.unknown()).safeParse(result).success) throw new GenerationError("PARSE_ERROR");
}

/**
 * 调用 LLM 生成 Agent 配置。
 *
 * `skills` 是调用方（Facade）按主体可见范围算好的候选集合：只在其中推荐，生成结果才能直接绑定；
 * 推荐范围之外的名称只会得到无效绑定。
 */
export async function generateAgentConfig(input: {
  readonly signal?: AbortSignal;
  readonly credentials: GenerationCredentials;
  readonly prompt: string;
  readonly skills: readonly VisibleSkill[];
}): Promise<AgentGenerationResult> {
  const { prompt, skills } = input;
  const skillList = skills.map((s) => `- ${s.name}: ${s.description}`).join("\n");

  const systemPrompt = `你是一个智能体配置生成助手。根据用户的需求描述，生成智能体的配置信息。

你需要返回一个 JSON 对象，包含以下字段：
- name: 智能体的名称，必须是中文（如"周报助手"、"代码审查专家"、"PPT大纲生成器"）。禁止使用英文，禁止使用 kebab-case 或 snake_case，禁止包含连字符
- systemPrompt: 智能体的系统提示词，详细描述智能体的角色和行为
- skills: 推荐启用的技能名称数组，从下面的可用技能列表中选择

示例输出：
{"name": "周报助手", "systemPrompt": "你是一个周报撰写助手...", "skills": ["skill-name"]}

可用技能列表：
${skillList || "（暂无可用技能）"}

请只返回 JSON，不要包含其他内容。`;

  const result = await completeJson(
    input.credentials,
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: prompt },
    ],
    input.signal,
  );
  const checked = generatedAgent.safeParse(result);
  if (!checked.success) throw new GenerationError("PARSE_ERROR", checked.error);
  const parsed = checked.data;
  // 回显的密钥可能含 JSON 转义，只检查解码后会交给用户的文本。
  if ([parsed.name, parsed.systemPrompt].some((text) => text.includes(input.credentials.apiKey))) {
    throw new GenerationError("PARSE_ERROR");
  }

  // 将 LLM 返回的 skill 名称映射为 { id, name, description } 对象，前端用 name + description 展示、id 提交
  const skillNameToInfo = new Map(
    skills.map((s) => [s.name.toLowerCase(), { id: s.id, name: s.name, description: s.description }]),
  );
  const mappedSkills = parsed.skills
    .map((name: string) => skillNameToInfo.get(name.toLowerCase()))
    .filter((item): item is SkillItem => !!item);

  return {
    name: parsed.name,
    systemPrompt: parsed.systemPrompt,
    skills: mappedSkills,
  };
}
