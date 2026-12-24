/**
 * agents.ts — Agent 配置域 API 模块
 *
 * 封装 Agent 配置的 CRUD、模板查询、默认值设置等操作。
 * 后端使用标准 REST 端点（GET/POST/PUT/DELETE），域模块内部抽象为具名方法。
 */

import { request } from "@fenix/web-runtime/api/request";
import type { OrgRequestOptions } from "@fenix/web-runtime/contexts/org-session";
import type { AgentDetail, AgentInfo, ResourceAccessView } from "@fenix/web-runtime/types/config";

/** Agent 模板 */
interface AgentTemplate {
  id: string;
  name: string;
  description: string;
  prompt: string;
  skills: string[];
}

/** 模板列表响应 */
interface AgentTemplatesResult {
  templates: AgentTemplate[];
}

/** 当前组织和用户的置顶时间，未置顶时为空。 */
interface AgentPin {
  pinnedAt: string | null;
}

/** Agent 列表响应：后端在 data 中返回 default_agent + agents 数组 */
interface AgentListResult {
  default_agent: string | null;
  agents: (AgentInfo & AgentPin)[];
}

/**
 * 创建/更新响应：与后端 `toSaveResult`（`src/server/routes/web/config/agent-route-support.ts`）
 * 的返回一一对应——名称、资源 id 与授权视图字段（`scope` + `access`）恒返回，供保存后立即更新界面状态。
 *
 * 授权视图字段声明为**必填**：写路径的返回不经过部分响应或旧缓存，缺字段只可能是契约漂移，
 * 按可选声明会让消费点把「后端改了字段名」误读成「本地保守降级」。
 */
interface AgentSaveResult extends ResourceAccessView {
  id: string;
  name: string;
  /** 归属组织展示名；身份名录不可用时后端整字段省略。 */
  organizationName?: string;
}

/** 设置默认 Agent 响应：与后端 `handleSetDefault` 的返回一一对应（个人资源没有归属组织可展示）。 */
interface AgentSetDefaultResult extends ResourceAccessView {
  default_agent: string;
  /** 归属组织展示名；身份名录不可用时后端整字段省略。 */
  organizationName?: string;
}

interface AgentRestartResult {
  environmentIds: string[];
  restartedInstanceIds: string[];
}

/**
 * 智能生成结果：与后端 `AgentGenerationResultSchema`
 * （`packages/resources/agent-config/src/server/schemas/agent-generation.schema.ts`）逐字段对称。
 * 这里写仓库根相对路径而非包内相对路径：本文件是包内 `web/` 交付物，读者（含宿主消费方）从
 * 仓库根找的是同一个 owner 包的 `src/server/`，只写 `src/server/...` 会被误当成宿主 `apps/server/src/`。
 *
 * 与表单侧的 `GenerationFormData`（`web/pages/agent-panel/components/AgentGenerationForm.tsx`）形状相同但
 * 归属不同：这里是端点契约（后端改字段名时随 schema 一起改），那里是表单视图模型。域模块不从页面取类型，
 * 页面直接消费本结果即可（结构相容）。
 */
interface AgentGenerationResult {
  name: string;
  systemPrompt: string;
  skills: { id: string; name: string; description: string }[];
}

/** 删除响应：后端返回 data: null */
type AgentDeleteResult = null;

export const agentApi = {
  /** 获取 Agent 模板列表 */
  templates: () => request<AgentTemplatesResult>("/web/config/agents/templates", { method: "GET" }),

  /** 按一句话描述智能生成 Agent 配置（名称、系统提示词、推荐 Skill） */
  generate: (prompt: string) =>
    request<AgentGenerationResult>("/web/agent-generation", { method: "POST", body: { prompt }, timeout: 40_000 }),

  /** 获取 Agent 列表，包含默认 Agent 信息和关联资源标签 */
  list: (options?: OrgRequestOptions) => request<AgentListResult>("/web/config/agents", { ...options, method: "GET" }),

  /** 仅修改当前用户的侧栏偏好，不涉及智能体配置的写权限。 */
  setPinned: (id: string, pinned: boolean, options: OrgRequestOptions) =>
    request<AgentPin>("/web/config/agents/:id/pin", {
      ...options,
      method: pinned ? "PUT" : "DELETE",
      params: { id },
    }),

  /** 获取单个 Agent 详情，包含 skill、MCP、知识库和 site 关联信息 */
  get: (id: string) => request<AgentDetail>("/web/config/agents/:id", { method: "GET", params: { id } }),

  /** 更新 Agent 配置，并同步知识库、Skill 与 MCP 关联 */
  set: (id: string, data: Record<string, unknown>) =>
    request<AgentSaveResult>("/web/config/agents/:id", { method: "PATCH", params: { id }, body: { data } }),

  /** 创建新的 Agent 配置 */
  create: (name: string, data: Record<string, unknown>) =>
    request<AgentSaveResult>("/web/config/agents", { method: "POST", body: { name, data } }),

  /** 使用最新配置重启该 Agent 绑定 Environment 下的活跃 runtime，保留持久 Instance。 */
  restart: (id: string) =>
    request<AgentRestartResult>("/web/config/agents/:id/restart", { method: "POST", params: { id } }),

  /** 删除 Agent 配置（内置 Agent 不可删除） */
  del: (id: string) => request<AgentDeleteResult>("/web/config/agents/:id", { method: "DELETE", params: { id } }),

  /** 删除 Agent 配置（别名，兼容 sidebark 等仍使用 .delete() 的调用方） */
  delete: (id: string) => request<AgentDeleteResult>("/web/config/agents/:id", { method: "DELETE", params: { id } }),

  /** 将指定 Agent 设为当前用户的默认 Agent */
  setDefault: (name: string) =>
    request<AgentSetDefaultResult>("/web/config/agents/default", { method: "POST", body: { name } }),
};
