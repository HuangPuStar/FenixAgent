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

## CE 时间线正文插槽

- 首次历史证明缺失时，当前会话正文与其动作继续封闭；已认证且不处于终态的面板仍显示恢复入口。失败、重试和所需文档证明仅属于当前授权与逻辑会话；同会话重连保留失败提示但重建文档证明。授权或 ACP 会话切换废弃旧恢复动作，重连和实时差量不等同于恢复证明。
- 问答与权限等待均按服务端签发的轮次归属呈现。旧问答记录没有轮次时只表示会话级等待，不从当前轮次推断归属。批量释放内容块时保留相邻块的有限轮次证据，按每个实际恢复的块解除截断状态。
- 自定义正文与原版共用同一滚动、输入和交互壳。原版的选区引用和提示词定位仅在原版正文实际挂载时可用；自定义展示使用受当前可见结果和生命周期约束的引用能力。
- 文件候选不构成授权。CE 在同一作用域内按轮次与路径保留仍在窗口内的授权，新增候选独立探测（并发上限 4，每次 5 秒，超时拒绝），打开时复验；移出窗口与授权身份变化使旧文件标识失效。只有最新已提交的预览端口收到通过复验的结果。
- 纯文本和富 Markdown 共用正文发布边界。普通 HTML 外壳不阻隔 Markdown 字面代码；外壳结束标签可紧跟有效的围栏终点，但只有匹配的普通外壳和 Markdown 确认的闭合围栏才可缩短临时代码区间。非代码区的危险 HTML 正文与注释不发布。在通用文件定位器过滤之前，按去掉包装并归一化后的正文匹配同轮精确路径；正文脱敏与文件授权独立。
- 公开错误沿用聊天协议注册表的类型、公开 ID 和英文安全摘要校验，经前端边界重新投影后发布；UI 语言资源仅负责呈现，不参与协议校验。

## 会话分组

1. Chat Space 由 `@fenix/agent-runtime` 持有，按 `(instanceUid, userId)` 隔离；Facade 校验实例与组织归属，分组不改变 ACP 会话本身。
2. 同一实例内，一个会话至多属于一个显式分组；「默认」展示未归组会话，不创建默认分组记录。将会话移出分组只解除归属，不删除会话。
3. 在分组内新建会话时，以本次 `create_session` 的 committed Ack 返回的真实 ACP session ID 写入归属，不能根据共享投影的 active session 猜测，避免多标签页串组。
4. 归属移动仅由指针拖拽触发。当前触屏与键盘没有等效移动入口；增加入口前需单独验证复合会话行的焦点与可访问性。
