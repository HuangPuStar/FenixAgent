# Chat 前端界面

> 状态：收敛文档（2026-08-06 修订）。原"Agent 接口"文档中的传输层、协议与数据流描述已由 `19-yjs-chat-streaming.md`（实现基线）完整覆盖，本文档仅保留前端 UI 层的用户能力与组件地图。
> 定位：前端交互式 Chat 的**服务端架构、Y.Doc 协议与数据流**见 `docs/arch/19-yjs-chat-streaming.md`；实例与编排域（spawn / 生命周期）见 `docs/arch/20-orchestration-management.md`；文件信道见 `docs/arch/12-files.md`。
> 约定：描述与代码一致的真实架构；组件路径以相对路径引用。

## 前端能力

前端 ChatPanel / ArtifactsPanel 为用户提供以下交互能力：

| 能力 | 承载组件 | 说明 |
|------|---------|------|
| 流式对话 | ChatPanel | 实时逐字渲染 Agent 回复，支持 Markdown / 代码块高亮 |
| 工具调用可视化 | ChatPanel | 展示工具名、参数、执行进度和结果 |
| 权限审批 | ChatPanel 弹窗 | Agent 执行敏感操作前弹出 ask/allow/deny 三态选择；数据来自 Session Doc `pendingPermissions`（CAS 解析，见 19 号 §8.1） |
| 反问交互 | ChatPanel | Agent 向用户提问时展示问题，用户补全后继续 |
| 产出物浏览 | ArtifactsPanel | 查看 Agent 生成的文件、代码、图片等产出物，支持实时刷新 |
| 工作区文件管理 | ArtifactsPanel / FilePicker | 浏览工作区目录树、上传文件供 Agent 读取、下载生成的文件；HTTP 侧经 `/web/environments/:id/fs/*`（见 12-files.md） |
| 会话切换 | AgentSidebar | 列出历史会话、切换继续对话 |
| Agent 状态感知 | 状态栏 | 显示连接状态、Agent `capabilities`、当前模型等运行时信息 |

## 组件地图

前端只建立**一条** WebSocket 连接：ChatPanel 挂载时通过 `createYjsWs()` / `buildYjsUrl()`（`packages/agent-runtime/web/yjs/yjs-ws.ts`）连接 `/acp/yjs/:agentId`，所有 Agent 交互（会话、消息、权限、状态）经 YJS CRDT 增量同步完成，不再有独立的 relay / JSON-RPC 通道。

| 组件 | 文件 | 职责 |
|------|------|------|
| ChatPanel | `packages/agent-runtime/web/agent-panel/ChatPanel.tsx` | 创建 YJS WS 连接、管理连接状态（connecting/connected/error）、监听 `agent:reconnect` 事件重建连接 |
| ACPMain | `packages/ui-components/web/chat/shell/ACPMain.tsx` | 会话引导 bootstrap：等待 Agent `capabilities` 后列出会话并选择/新建；sessions 增量可能分多次到达，用防抖（300ms）等待列表稳定后再执行引导 |
| ChatInterface | `packages/ui-components/web/chat/shell/ChatInterface.tsx` | 核心中枢——注册所有 ACP handler，消费 Chat Doc / Session Doc 渲染 `ThreadEntry[]`，管理 isLoading / errorMessage / todoItems 状态 |
| AgentSidebar | `apps/web/src/shell/AgentSidebar.tsx` | 会话列表与切换 |
| ArtifactsPanel | `apps/web/src/pages/agent-panel/artifacts/ArtifactsPanel.tsx` | 产出物与文件浏览 |
| FilePicker | `packages/ui-components/web/chat/shell/FilePickerPanel.tsx` / `packages/agent-runtime/web/agent-panel/FilePickerDialog.tsx` | 工作区文件选择与上传 |

## 权威边界

| 关注点 | 权威文档 |
|--------|---------|
| 传输层（`/acp/yjs` WS、配额、背压、断链） | [19-yjs-chat-streaming](./19-yjs-chat-streaming.md) |
| Y.Doc schema、Turn 状态机、Action/Ack 协议 | [19-yjs-chat-streaming](./19-yjs-chat-streaming.md) |
| 实例 spawn / 生命周期 / 编排域 | [20-orchestration-management](./20-orchestration-management.md) |
| 文件操作信道（file-ws、条件请求、变更事件） | [12-files](./12-files.md) |

## 会话正文渲染插槽

1. `ChatPanelHostPorts.renderBody` / `renderBodyKey` 可选；`ChatPanel` 支持按实例覆盖，传入时在 `ChatView` 既有滚动容器内整段替换正文，未传入时原版路径不变。
2. 插槽输入为原版同源数据：`entries`、`sessionState`（可为 null）、`historyScopeKey`、`isLoading`、`readonly`、`sessionReady`、`sessionId` / `envId`、分页与空态回调、`scrollAnchor`、`onQuote` / `onApplySuggestedPrompt` / `onOpenWorkspaceFile` / `onSubmitText`、`renderDefault`；不提供额外的安全投影、文件授权或动作协议。
3. 回合分组、可见文本、脱敏、文件打开与卡片动作安全由使用方负责；`entries` / `sessionState` 含工具原始输入输出，服务端仍是数据权限的最终裁决方。
4. 外壳（`Conversation` 滚动节点、输入岛、权限/提问/状态/队列面板、Y.Doc 订阅）在切换视图时不重建；自定义正文启用时 `PromptJumpRail` 与 `ChatSelectionAction` 不挂载，正文容器解除原版 `max-w` 窄栏锁。
5. 切换视图或 `renderBodyKey` 时外壳自动捕获/恢复滚动锚点；原版消息/回合根节点与自定义回合根节点标注 `data-chat-anchor={entryId}`（常量 `CHAT_SCROLL_ANCHOR_ATTR`）。自定义视图应为与原版同源的每个条目（含助手回复）标注同名锚点；仅按回合标注时，若原版捕获的是助手回复锚点会找不到匹配节点，退化为 `scrollTop`。活动链内部被独立滚动容器裁剪的条目不作为外层锚点。
6. 自定义 renderer 应传入稳定引用；同步抛错时在同一外壳内回退原版正文（含提示词导航与选区动作）。诊断记录只含 `chat_body_renderer_error` 与换代键；React 默认的边界错误报告仍可能输出错误 message（浏览器控制台，仅当前用户可见），壳不额外记录正文或入参；会话/投影换代或更换 renderer 后自动恢复。
7. 原版正文由独立 `DefaultChatBody`（`React.memo`）承载且不接收 `sessionState`；未启用插槽时 `sessionState` 更新不得触发正文重渲染。
8. `ChatPanel` 在 Session Doc 绑定当前投影后才挂载自定义正文。`ChatInterface` 优先沿用宿主的换代键，缺省时组合 Agent、实例与 ACP 会话身份。启用自定义正文时，仅有活跃 Chat Doc 而缺少可选 Session Doc 的宿主保留普通输入框，暂停自定义正文。两份快照都存在但会话 ID 不一致时暂停正文和输入。两者均为空时仍可懒创建。普通输入框、OpenUI 和正文插槽的首条消息均以本次创建回执为准。只有原实例、原业务上下文内的活跃会话与回执一致，连接就绪且可写时，才按原意图直发或入队。仅有 Chat Doc 时普通输入框和 OpenUI 可补发，正文插槽还须等待 Session Doc 对齐。如有在途直发，待其结束后按最新提交的权限和会话归属重新检查。外壳等待回执最多 20 秒，覆盖 ChatPanel 的 15 秒回执期限。收到回执后另等最多 20 秒。未确认创建或已创建但未能派发时，分别提示并停止自动补发，用户可取回原始文本追加到输入框或丢弃。已确认的草稿只能在回执对应的 ACP 会话取回。同一实例内切换业务上下文或 ACP 会话时，已取回的正文回到原处的恢复提示，输入框保留取回前的独立草稿。跨分隔符编辑后无法区分两部分时，整段保留在原会话。隐藏提示词和已取出的上下文不进入输入框。
   - 业务切换会终止自动补发。仍在等待的创建回执在原期限内继续用于确认草稿归属，不占用新业务的创建入口。连续取回只追加到原有独立输入之后。含图片、引用、附件或 MCP 的提交若被拦截，按完整消息重试。
   - 同一面板改绑其他实例时撤销原实例的待发消息和恢复入口。普通输入框和 OpenUI 的目标就绪后，上一条直发尚未结束时沿用回执后的剩余等待时间。超时后停止补发，若当前处于其他会话，仅提示返回原会话处理。若此时切换业务上下文或会话，停止自动补发并提示用户返回。仅在原业务上下文、原会话可写且没有在途发送、运行中任务或待发队列阻塞时，才允许手动重试保留的完整消息。
   - `ChatPanel` 在连接状态分支外持有队列失败记录。断线卸载 `ACPMain` 后，同一组织、用户和实例重连后仍可手动重试或丢弃因版本冲突、限流而被拒的输入。记录只保存在该面板内存中，不写入 Y.Doc。主站隐藏缓存面板时保留原面板记录，恢复可见或重连均不触发重放。改绑其他组织、用户或实例，或卸载面板时清除。
   - 入队、派发和取回失败只在原业务上下文和原 ACP 会话可写时重试。入队重试保留原始内容块，不重新消费场景或上下文。断线或队列能力不可用时保留提示和丢弃入口，禁止重试。面板改绑实例使旧冲突回执失效，切回也不会恢复。
   - 宿主返回 `false` 代表未接手，外壳保留消息。宿主接手后由宿主负责回执、失败和结果未知的处理，外壳不重复重放。命令代次缺失时，宿主将收到的输入作为未发出的本地草稿保留，不分配命令 ID，不自动发送。
   - 输入框和正文的草稿恢复记录只保存在当前聊天外壳内存中，改绑实例或卸载外壳时清除。
9. `ChatView` 以 `historyScopeKey ?? sessionId ?? null` 统一标识消息窗口、正文、故障回退与滚动锚点。换代键和 `renderBodyKey` 分别参与正文身份判断，任一变化都重挂载自定义正文。
10. 会话换代、替换渲染器或视图键、故障回退或 `ChatView` 卸载时，在旧正文布局清理前撤销操作绑定。旧正文的引用、建议提示词、文件打开、文本提交、历史加载和滚动操作均失效，即使切回同名会话也不恢复。同一代的 `onSubmitText` 调用时使用最新已提交的发送入口，按当前运行和队列状态分流。进入只读、尚未就绪或撤销发送入口时，旧正文的布局清理也不能提交。

## 会话分组

1. Chat Space 由 `@fenix/agent-runtime` 持有，按 `(instanceUid, userId)` 隔离；Facade 校验实例与组织归属，分组不改变 ACP 会话本身。
2. 同一实例内，一个会话至多属于一个显式分组；「默认」展示未归组会话，不创建默认分组记录。将会话移出分组只解除归属，不删除会话。
3. 在分组内新建会话时，以本次 `create_session` 的 committed Ack 返回的真实 ACP session ID 写入归属，不能根据共享投影的 active session 猜测，避免多标签页串组。
4. 归属移动仅由指针拖拽触发。当前触屏与键盘没有等效移动入口；增加入口前需单独验证复合会话行的焦点与可访问性。
