# 会话正文渲染插槽：最小整段替换方案（修订版）

> 2026-12-10 修订草案。目标：在现有聊天壳内提供可自由替换的整段正文渲染插槽；原版与多套自定义视图可随时切换，分组、展示、脱敏、文件与业务动作边界由使用方负责。

## 01　目标

1. 在现有聊天壳内提供一个可选的整段正文渲染插槽 `renderBody`，支持在「原版正文」与任意数量「自定义正文」之间自由切换。
2. 未传 `renderBody` 时，原版视觉、DOM 结构、性能（`React.memo`）与交互行为完全不变。
3. 外层滚动容器（`Conversation` / `StickToBottom`）、回到底部按钮、输入框（`ChatComposer`）、权限/提问/状态/待发送队列面板、以及 Y.Doc 订阅仍由聊天壳持有，切换正文渲染器时不重建。
4. 自定义渲染器拿到与原版正文同源的数据与外壳交互回调，可自由决定排版宽度、分组、展示形态、脱敏策略和交互卡片。
5. 不新增后端接口、协议字段、数据库表或迁移。

## 02　非目标

1. 不在聊天壳内提供安全回合投影、文件授权租约、路径脱敏、HTML 发布边界或恢复证明。
2. 不定义通用卡片动作协议或业务数据授权机制。
3. 不在聊天壳内保存「原版 / 自定义」视图偏好；切换入口与持久化由宿主负责。
4. 不做消息级（per-message）细粒度插槽，只做整段正文替换。

## 03　最小契约

类型定义位于 `@fenix/ui-components/chat/view/chat-body-slot.ts`（经 `@fenix/ui-components/chat/types` 导出）：

```ts
import type { ReactNode } from "react";
import type { SessionStateSnapshot, ThreadEntry } from "@fenix/ui-components/chat/types";

/**
 * 可选 DOM 锚点属性：原版正文与自定义正文均可在回合/消息根节点标注该属性，
 * 用于切换渲染器时跨视图恢复同一阅读位置；未标注时自动退化为贴底或 scrollTop 保持。
 */
export const CHAT_SCROLL_ANCHOR_ATTR = "data-chat-anchor" as const;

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

export interface TimelineScrollAnchorHandle {
  readonly isAtBottom: () => boolean;
  readonly scrollToBottom: (behavior?: "instant" | "smooth") => void;
  readonly captureAnchor: () => TimelineScrollAnchor | null;
  readonly restoreAnchor: (anchor: TimelineScrollAnchor | null) => void;
}

export interface ChatBodyRenderProps {
  /** 与原版正文相同的已截窗条目。 */
  readonly entries: readonly ThreadEntry[];
  /** 当前会话快照；初始化、未连接或无会话时为 null。 */
  readonly sessionState: SessionStateSnapshot | null;
  /** 会话/投影换代键（与 ChatInterface 窗口归属同源）。 */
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
   * readonly 或 !sessionReady 时调用为空操作。
   */
  readonly onSubmitText?: (text: string) => Promise<void> | void;
  /**
   * 回退到原版正文（纯 Element 工厂，内部不执行 Hooks，可在条件分支中安全调用）。
   * 用于空态复用或局部降级。
   */
  readonly renderDefault: () => ReactNode;
}

export type ChatBodyRenderer = (props: ChatBodyRenderProps) => ReactNode;
```

## 04　接入点与透传链路

全链路统一命名为 `renderBody`（与现有 `renderPeriTaskDetail`、`renderFilePicker` 命名规范一致），并配可选 `renderBodyKey` 用于显式区分同一函数引用下的多视图切换：

| 层级 | 文件路径 | 新增 Props / 字段 | 说明 |
| --- | --- | --- | --- |
| 正文壳 | `packages/ui-components/web/chat/view/ChatView.tsx` | `renderBody?: ChatBodyRenderer`<br>`renderBodyKey?: string`<br>`sessionState?: SessionStateSnapshot \| null`<br>`historyScopeKey?: string \| null`<br>`readonly?: boolean`<br>`sessionReady?: boolean`<br>`onSubmitText?: (text: string) => Promise<void> \| void` | 承载滚动容器、错误边界、自动锚点恢复与原版/自定义分流 |
| 会话壳 | `packages/ui-components/web/chat/shell/ChatInterface.tsx` | `renderBody?: ChatBodyRenderer`<br>`renderBodyKey?: string` | 计算统一的 `effectiveHistoryScopeKey` 并透传给 `ChatView`；封装 `onSubmitText` 复用 `handleChatInputSubmit` |
| 主框架 | `packages/ui-components/web/chat/shell/ACPMain.tsx` | `renderBody?: ChatBodyRenderer`<br>`renderBodyKey?: string` | 原样透传给 `ChatInterface` |
| 宿主端口 | `packages/agent-runtime/web/agent-panel/chat-panel-host-ports.ts` | `renderBody?: ChatBodyRenderer`<br>`renderBodyKey?: string` | 全局默认注入口 |
| 面板壳 | `packages/agent-runtime/web/agent-panel/ChatPanel.tsx` | `renderBody?: ChatBodyRenderer`<br>`renderBodyKey?: string` | 支持按实例覆盖 `hostPorts.renderBody`（优先取 `props.renderBody ?? hostPorts.renderBody`） |
| 宿主装配 | `apps/web/src/pages/agent-panel/ChatArea.tsx` | 可选按页面 / Agent 透传 | 既可全站统一注入，也可按 `ProdView` 或单个 Agent 定制 |

约定：
- 不在聊天壳内新增 `displayMode`、视图枚举或持久化偏好字段。
- `renderBody` 传稳定函数/模块级引用；若使用方用同一渲染器函数内部切换子视图，可通过更新 `renderBodyKey` 告知外壳触发锚点捕获/恢复与错误边界重置。

## 05　外壳边界与 DOM 解耦

为了真正做到「随便更换正文渲染」，必须解绑 `ChatView` 中原本隐式耦合原版 DOM 的三个部分：

1. **外壳保留项（原版与自定义共用，切换时不重建）**：
   - `Conversation`（`use-stick-to-bottom` 滚动容器）与 `ConversationScrollButtons`（回到底部按钮）。
   - `ChatInterface` 内的 `OpenUIActionProvider`、`PermissionPanel`、`QuestionPanel`、`ChatStatusPanel`、`UserInputQueuePanel`、`ChatComposer`。
2. **自定义正文启用时默认解绑项**：
   - **`PromptJumpRail` 不挂载**：该组件强依赖原版 `#chat-entry-${entry.id}` 与 `data-active-prompt` DOM 契约；自定义视图若不按该规则渲染会导致跳转轨点击失效。
   - **`ChatSelectionAction` 不挂载**：该组件监听全局划词并弹出「添加到对话」，在自定义交互卡片/表格/表单视图中会误触发；自定义渲染器需要引用能力时直接调用 `props.onQuote` 即可。
   - **`ConversationContent` 解除窄栏锁死**：原版分支保留 `min-h-full max-w-200 gap-0 pt-7.5 pb-2 sm:pt-7.5 sm:pb-2`；自定义分支使用无宽度锁定的全宽容器（`min-h-full w-full min-w-0`），允许使用方自由实现宽屏看板、双栏对比或表格流布局。

## 06　生命周期、隔离与性能

### 1. 独立宿主组件与 Hooks 隔离

`ChatView` **禁止**在自身 render 函数体中直接执行 `{renderBody(props)}`。必须拆为独立子组件：

```tsx
function CustomBodyHost({
  renderBody,
  renderProps,
}: {
  renderBody: ChatBodyRenderer;
  renderProps: ChatBodyRenderProps;
}) {
  return React.createElement(renderBody, renderProps);
}
```

- 渲染器必须作为组件元素渲染（`React.createElement`），不能直接调用函数，否则 Hooks 会挂到 `CustomBodyHost` 实例上，「自定义 A ↔ 自定义 B」切换时可能触发 Hooks 数量/顺序异常。
- 保证同步抛错能够被外层 `ErrorBoundary` 正常捕获。

### 2. 错误边界与自愈

- `CustomBodyHost` 外层包裹 `BodyErrorBoundary`，重置条件同时包含 `effectiveHistoryScopeKey`、`renderBody` 与 `renderBodyKey`（renderer 与 key 分别比较，key 不得掩盖 renderer 替换）。
- 同步抛错时在同一 `Conversation` 外壳内回退渲染 `DefaultChatBody`，记录非敏感诊断码（`chat_body_renderer_error` + 原始 `historyScopeKey`，调用方不应将敏感信息编入该换代键）。React 19 默认仍会把被边界捕获的错误输出到浏览器控制台，其 message 可能包含渲染入参片段；诊断记录本身不输出正文与原始工具参数。
- 用户切换会话或切换至其他渲染器时，错误边界自动重置恢复，不会永久卡在降级态。

### 3. 会话切换与卸载

- `ChatPanel` 等待 Session Doc 的绑定键与当前投影换代键一致后才挂载自定义正文，防止首帧用上一会话的快照初始化局部状态。
- `ChatInterface` 让数据窗口和正文共用宿主的 `historyScopeKey`。缺省时使用 `JSON.stringify([agentId, rcsSessionId, detailSessionId, activeSessionId, snapshot?.acpSessionId])`，同一实例内切换 ACP 会话也会换代。启用自定义正文时，仅有活跃 Chat Doc 而缺少可选 Session Doc 的宿主保留普通输入框，暂停自定义正文。两份快照都存在但会话 ID 不一致时暂停正文和输入。两者均为空时仍可懒创建。正文触发的首条消息只向本次创建回执确认的会话补发，须等待活跃会话与快照对齐且可写。如有在途直发，待其结束后按最新提交的权限和会话归属重新检查。外壳等待回执最多 20 秒，覆盖 ChatPanel 的 15 秒回执期限。收到回执后另等最多 20 秒。未确认创建或已创建但未能派发时，分别提示并停止自动补发，用户可取回原始正文追加到输入框或丢弃。已确认的草稿只能在回执对应的 ACP 会话取回。同一实例内切换业务上下文或 ACP 会话时，已取回的正文回到原处的恢复提示，输入框保留取回前的独立草稿。跨分隔符编辑后无法区分两部分时，整段保留在原会话。隐藏提示词和已取出的上下文不进入输入框。
   - 业务切换会终止自动补发。仍在等待的创建回执在原期限内继续用于确认草稿归属，不占用新业务的创建入口。连续取回只追加到原有独立输入之后。含图片、引用、附件或 MCP 的提交若被拦截，按完整消息重试。
   - 普通输入框和 OpenUI 等待活跃会话最多 10 秒。绑定目标后，上一条直发尚未结束时继续等待。若此时切换业务上下文或会话，停止自动补发并提示用户返回。仅在原业务上下文、原会话可写且没有在途发送、运行中任务或待发队列阻塞时，才允许手动重试保留的完整消息。
   - 入队、派发和取回失败只在原业务上下文和原 ACP 会话可写时重试。入队重试保留原始内容块，不重新消费场景或上下文。
   - 宿主返回 `false` 代表未接手，外壳保留消息。宿主接手后由宿主负责回执、失败和结果未知的处理，外壳不重复重放。命令代次缺失时，宿主将收到的输入作为未发出的本地草稿保留，不分配命令 ID，不自动发送。
   - 恢复记录只保存在当前外壳内存中，切换实例或卸载时清除。
- `ChatView` 未收到换代键时使用 `sessionId ?? null`。错误边界以 `JSON.stringify([effectiveHistoryScopeKey, renderBodyKey])` 为键，任一维度变化时重建自定义正文。
- 换代、替换渲染器或视图键、故障回退或 `ChatView` 卸载时撤销旧正文的引用、建议提示词、文件打开、文本提交、历史加载和滚动操作。换代或发送入口变化时，在旧正文布局清理前撤销旧绑定。同一代的 `onSubmitText` 在调用时遵守最新已提交的只读、就绪与队列状态。
- 使用方不得跨 `historyScopeKey` 缓存旧 `entries`，且异步回调在触发宿主动作前应自行核对当前 `sessionId` / `historyScopeKey`。

### 4. 自动滚动锚点捕获与恢复

- `ChatView` 在 `Conversation` 内部实现 `TimelineScrollAnchorHandle`：
  - `captureAnchor()`：先检查 `isAtBottom()`；若未贴底，在滚动容器内扫描带 `[data-chat-anchor]` 的元素，取最接近视口顶部的节点记录 `anchorKey`、`offsetTop`，并同时保留当前 `scrollTop`；若无锚点元素，只记录当前 `scrollTop`。
  - `restoreAnchor(anchor)`：若 `anchor.atBottom` 则 `scrollToBottom("instant")`；否则查找 `[data-chat-anchor="${CSS.escape(anchor.anchorKey)}"]` 恢复到对应 `offsetTop`；找不到锚点节点则回退到 `anchor.scrollTop`。
- **原版正文**在消息/回合根节点上顺手标注 `data-chat-anchor={entry.id}`（零视觉影响）；读者停在长助手回复中间时，回复根节点同样可作为内容锚点。
- 当渲染器身份（`renderBody` / `renderBodyKey`）或自定义/默认正文选择（渲染器故障回退）变化而 `historyScopeKey` 不变时，`ChatView` 自动调用 `restoreAnchor()`。从原版切到自定义、自定义切回原版、两套自定义互切或故障回退均可保持阅读位置，且输入草稿、附件、待发送队列与 Y.Doc 订阅全程不丢。

### 5. `React.memo` 性能隔离

- 原版 `DefaultChatBody` 保持独立的 `React.memo`，仅依赖 `entries`、`isLoading` 及原版展示 props，**不接收 `sessionState`**。
- 当未传 `renderBody` 时，`ChatView` 顶层比较器忽略 `sessionState` 引用变化，确保 `pendingQuestions`、`replayState` 等字段更新不会击穿原版性能防线。

### 6. `renderDefault` 纯度约定

- `renderDefault` 仅返回 `<DefaultChatBody {...defaultProps} />` JSX 元素，函数体内不调用任何 Hook，允许自定义渲染器在空态、局部降级等任意条件分支下安全调用。

## 07　数据与责任边界

1. `entries` 与 `sessionState` 原样来自前端 Y.Doc 投影，包含工具调用、思考过程、附件等原始字段。
2. 使用方全权负责：回合归组、二次截窗、可见文本提取、展示侧脱敏、文件打开策略与卡片动作校验。
3. 服务端仍是数据与文件读取权限的最终裁决方；聊天壳不承担浏览器侧文件授权或路径过滤。
4. 常规文本提交可通过 `onSubmitText` 复用 `ChatInterface` 现有发送/入队链路；涉及自定义业务动作或非对话接口提交时，由使用方自行调用宿主服务。

## 08　对宿主侧渲染方案的影响

1. 宿主不再消费聊天壳派生的 `turns`、`ChatVisibleResult` 或 `changedFiles` 投影，统一从 `entries + sessionState` 自行派生（若多套自定义视图需要复用归组逻辑，可在宿主包内沉淀纯函数 `groupTurns` helper，不承担安全边界）。
2. 状态卡片、Markdown / OpenUI 渲染器、文件列表与路径展示完全由宿主自定义视图控制。
3. 若希望在「原版 ↔ 自定义」切换时精准停留在同一回合，应在自定义视图的对应节点标注 `data-chat-anchor={entryId}`，且尽量为与原版同源的每个条目（含助手回复）标注同名锚点；仅标注回合根节点时，若原版捕获的是助手回复锚点会找不到匹配节点，退化为 `scrollTop`。

## 09　验收标准

1. **零回归（不传 `renderBody`）**：原版视觉、DOM 结构、`PromptJumpRail`、`ChatSelectionAction`、`React.memo` 渲染次数与现有测试全部不变。
2. **整段替换（传 `renderBody`）**：仅替换正文区；`Conversation` 滚动容器、`ChatComposer`、权限/提问/状态/队列面板不重建；`PromptJumpRail` 与 `ChatSelectionAction` 不干扰自定义视图，宽屏内容不被 `max-w-200` 截断。
3. **自由切换**：原版 ↔ 自定义 A ↔ 自定义 B 多次来回切换时，输入草稿、附件、待发送队列和 Y.Doc 订阅不丢失；贴底或带 `data-chat-anchor` 的阅读位置自动保持。
4. **Hooks 与容错**：含内部 `useState`/`useEffect` 的自定义渲染器切换不触发 Hooks 报错；同步抛错时在同一外壳内回退原版正文，切会话或换渲染器后自动恢复。
5. **会话切换隔离**：`historyScopeKey` 变化时旧渲染器立即卸载，不展示新会话数据；旧回调不得写入新会话草稿。
6. **交互闭环**：自定义视图内调用 `onQuote`、`onApplySuggestedPrompt`、`onOpenWorkspaceFile(envId, path)`、`onSubmitText` 与 `renderDefault()` 均可正常工作。
7. **门禁与边界**：全量类型检查、架构边界检查（`.dependency-cruiser.cjs`）与单测通过；后端、协议、数据库零改动。

## 10　迁移清理与风险

### 迁移与清理

1. 移除旧插槽草案及实现中的安全回合投影、可见文本脱敏、HTML 发布边界、文件授权租约、恢复证明与对应服务端改动及测试。
2. 保留 `ChatView` 滚动外壳，拆分 `DefaultChatBody` 与 `CustomBodyHost`，按本文契约接入 `renderBody` / `renderBodyKey`。
3. 清理旧文档中关于文件授权、路径脱敏与动作屏蔽的条款，以本文档为准。

### 已知风险与应对

1. **敏感数据可见性**：自定义渲染器会直接拿到工具原始输入输出等字段——属明确的责任转移，在包导出注释与宿主接入文档中显式标注。
2. **无浏览器侧文件授权**：文件能否读取完全由服务端接口鉴权决定，前端不提供兜底拦截。
3. **异步卡片动作竞态**：会话切换后旧异步回调若未做生命周期校验可能触发宿主动作——使用方需在动作处理前比对当前 `sessionId` / `historyScopeKey`。
4. **无统一动作协议**：卡片按钮除纯文本提交（`onSubmitText`）外，其余业务动作协议与校验由使用方自行维护。
