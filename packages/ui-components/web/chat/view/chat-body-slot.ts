/**
 * 会话正文渲染插槽的公开契约：整段替换正文，外壳（滚动、输入、权限/提问、队列、Y.Doc）不变。
 *
 * 设计口径见 `docs/design/2026-12-10-chat-body-render-slot-design.md`。
 * `entries` / `sessionState` 是 Y.Doc 原始投影（含工具输入输出），使用方全权负责归组、展示脱敏、
 * 文件打开策略与卡片动作校验；聊天壳不提供安全投影或浏览器侧授权。
 */

import type { ReactNode } from "react";
import type { SessionStateSnapshot, ThreadEntry } from "../types";

/**
 * 可选 DOM 锚点属性：原版正文与自定义正文均可在回合/消息根节点标注该属性，
 * 用于切换渲染器时跨视图恢复同一阅读位置；未标注时退化为贴底或 scrollTop 保持。
 */
export const CHAT_SCROLL_ANCHOR_ATTR = "data-chat-anchor" as const;

/** 正文切换前捕获的滚动锚点；只在外壳滚动节点内有效。 */
export interface TimelineScrollAnchor {
  readonly historyScopeKey: string | null;
  readonly atBottom: boolean;
  /** 命中 `data-chat-anchor` 的锚点值（如 turnKey 或 entryId）。 */
  readonly anchorKey?: string;
  /** 锚点元素顶部相对滚动视口顶部的偏移量（px）。 */
  readonly offsetTop?: number;
  /** 无锚点且未贴底时的兜底 scrollTop。 */
  readonly scrollTop?: number;
}

/** 操作聊天壳既有滚动容器；不引入额外证明或授权状态。 */
export interface TimelineScrollAnchorHandle {
  readonly isAtBottom: () => boolean;
  readonly scrollToBottom: (behavior?: "instant" | "smooth") => void;
  readonly captureAnchor: () => TimelineScrollAnchor | null;
  readonly restoreAnchor: (anchor: TimelineScrollAnchor | null) => void;
}

/** 整段正文替换的输入；与原版正文共用同一份窗口条目和会话状态。 */
export interface ChatBodyRenderProps {
  /** 与原版正文相同的已截窗条目。 */
  readonly entries: readonly ThreadEntry[];
  /** 当前会话快照；初始化、未连接或无会话时为 null。 */
  readonly sessionState: SessionStateSnapshot | null;
  /** 会话/投影换代键（独立使用 ChatView 时默认取 sessionId）。 */
  readonly historyScopeKey: string | null;
  readonly isLoading: boolean;
  readonly readonly: boolean;
  readonly sessionReady: boolean;
  readonly sessionId?: string;
  /** 当前 Agent / Environment ID；调用 onOpenWorkspaceFile 时可直接传入。 */
  readonly envId?: string;
  readonly emptyTitle?: string;
  readonly emptyDescription?: string;
  readonly hasEarlierHistory: boolean;
  readonly earlierMessageCount: number;
  readonly historyLoading: boolean;
  readonly onLoadEarlierHistory: () => void;
  /** 外壳滚动句柄；外壳切换视图时会自动捕获/恢复，使用方也可主动调用。 */
  readonly scrollAnchor: TimelineScrollAnchorHandle;
  /** 复用原版交互回调：写入引用、填充建议提示词、打开工作区文件。 */
  readonly onQuote?: (text: string, sessionId?: string) => void;
  readonly onApplySuggestedPrompt?: (prompt: string) => void;
  readonly onOpenWorkspaceFile?: (envId: string, path: string) => void;
  /**
   * 可选：经 ChatInterface 完整提交链路发送纯文本消息
   * （自动复用无会话懒创建、运行中 peri steer 入队与 flushContext）。
   * 调用时使用本代最新提交入口，换代、卸载、只读或会话未就绪时为空操作。
   */
  readonly onSubmitText?: (text: string) => Promise<void> | void;
  /**
   * 回退到原版正文（纯 Element 工厂，内部不执行 Hooks，可在条件分支中安全调用）。
   * 用于空态复用或局部降级。
   */
  readonly renderDefault: () => ReactNode;
}

/**
 * 整段正文渲染器；未传入时保持原版正文。
 *
 * 宿主应传入稳定引用：引用变化会重置局部故障边界；同一函数内切换子视图时应改 `renderBodyKey`。
 */
export type ChatBodyRenderer = (props: ChatBodyRenderProps) => ReactNode;
