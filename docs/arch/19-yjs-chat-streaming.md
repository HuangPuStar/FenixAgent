# Chat 流式对话全链路架构
# YJS Chat Streaming 实现基线

> 状态：实现基线（2026-08-18 修订，对齐 `feature/chat-task` 当前实现；`bun run precheck` 与前端生产构建全绿；2026-09-23 按实现核对会话标识链路——rcs key 第三段为 `instanceUid`，订正 §3.2 标识规则与 §4.1 多实例隔离/locator 校验，未重跑 precheck 与前端构建）
> 范围：浏览器 → 主服务 → Machine 的流式对话链路、关键实体生命周期、数据归属与隔离、典型用户场景。
> 定位：本文档描述**已验证实现**，是前端交互式 Chat（YJS 路径）的权威架构契约。代码演进偏离时，先更新本文档再改代码；关键实现文件以相对路径引用（行号不维护，以语义为准）。
> 约定：Chat 域实现集中在 `packages/chat-channel`（协议基础 + 聚合层 + 控制面），宿主仅保留桥接（`packages/agent-runtime/src/server/services/chat-channel-bootstrap.ts` 装配单例 + `packages/agent-runtime/src/routes/acp/index.ts` WS 端点）；模块归属见 §2.3 实现位置列。
> 实现差异速览（评审决策，详见对应章节）：事件日志与租约不实现（Q5，§7.2/§8.2）、Y.Doc schema 一次性切换无兼容窗口（Q4，§5.4）、ACP 私有帧在 ACPChannel 边界内规范化为事件（Q6，§6.2）、前端信封只发 `commandId`（Q9，§7.1）；连接初始化采用 generation-aware state-vector 差量握手，`load_session` / `create_session` 通过 projection replacement 切换干净世代，禁止在旧 Y.Doc 上 clear 后重放。

## 1. 总体架构

```mermaid
flowchart TB
    subgraph Browser["Browser"]
        CP["ChatPanel"]
        CS["ChatStore"]
        SS["SessionStore"]
        YW["YjsWsClient"]
    end

    classDef transport fill:#f6f8fa,stroke:#9aa4b2,stroke-dasharray:4 4,color:#667085

    subgraph CAC["ChatChannelController\n（packages/chat-channel/src/channel/）"]
        YG["Yjs Gateway\ngateway.ts"]:::transport
        SC["SessionChannel\nsession-channel.ts"]
        CC["CommandCoordinator\ncommand-coordinator.ts"]
        REH["RelayEventHandler\nrelay-event-handler.ts"]:::transport
    end
    subgraph CAS["AgentSessionState\n（packages/chat-channel/src/state/）"]
        TR["EventAggregator\naggregator.ts"]
        DM["DocManager\ndoc-manager.ts"]
        BB["YjsBroadcaster\nbroadcaster.ts"]
    end
    subgraph Protocol["协议基础\n（packages/chat-channel/src/protocol/）"]
        TRL["Translator\ntranslator.ts\n出站：action → ACP JSON-RPC"]
        ACPC["ACPChannel\nacp-channel.ts\n入站：私有帧 / session/update → 规范化事件"]
    end
    subgraph Host["宿主桥接（packages/agent-runtime/src/server/services/ + packages/agent-runtime/src/routes/acp/）"]
        HOST["chat-channel-bootstrap\nChatChannelDependencies 装配"]
        ENSURE["ensureRunning\n（编排域复用 / 创建实例）"]
        RELAY["connectAgentRelay\n共享 relay 连接"]
    end
    subgraph Orchestration["编排域\n（packages/orchestration，见 20 号文档）"]
        CTRL["AgentController\nspawn / stop / list"]
        ANODE["AgentNode / AgentNodeService\n节点连接与引用计数"]
    end

    subgraph Machine["Machine"]
        RT["Machine Runtime"]
        AD["AcpDispatcher"]
        AG["Agent Engine"]
    end

    CP -->|"subscribe"| CS & SS
    YW -->|"applyUpdate"| CS & SS
    CP -->|"actions"| YW
    YG <-->|" "| SC
    SC -->|"校验后的 command"| CC
    CC -->|"串行化 Agent 命令"| TRL
    TRL -->|"ACP JSON-RPC（cwd 注入）"| REH
    CC -->|"用户消息 / 命令状态"| TR
    REH <-->|"command / ACP 数据（共享 relay）"| HOST
    HOST -->|"实例复用 / 创建"| ENSURE
    ENSURE -->|"复用"| CTRL
    CTRL -->|"记账"| ANODE
    HOST -->|"relay 连接"| RELAY
    RELAY -->|"信道"| ANODE
    ANODE -->|"ACP WS"| RT
    RT -->|"管理：拉起 / 回收"| AD
    AD <-->|"ACP 协议"| AG
    REH -->|"规范化 Agent events"| TR
    TR -->|"归并为实时状态更新"| DM
    DM -->|"实时 update"| BB
    BB -->|"本节点与跨节点广播"| SC
    ACPC -.->|"入站规范化（REH 内部调用）"| REH
    YW <-->|"action / keep_alive / yjs:update"| YG

```

## 2. 架构原则与权威边界

### 2.1 核心原则

1. **业务事实由服务端单写**：浏览器可以提交意图，但不能直接写入共享 Chat Doc。用户消息、Agent 消息、工具调用和会话状态仅由当前会话的服务端写入者提交。
2. **YJS 是实时状态投影，不是业务命令总线**：YJS Update 用于同步已经确认的会话事实；创建会话、发送消息、取消生成、权限应答等操作使用显式 Action。
3. **Instance ACP session data 是实时恢复真相，Y.Doc 是随实例生命周期存在的镜像**：Durable Store 仅保存业务会话元数据；Redis 只承担存活实例的有界热快照、active generation 恢复和跨节点同步，不能把已断链实例的旧 Y.Doc 提升为业务真相。
4. **同一 Instance ACP session 的消息按其协议顺序处理**：服务端必须将其数据单写入对应 `rcsSessionId` 的 Y.Doc，避免重连或复用实例产生混写。
5. **传输至少一次，领域效果恰好一次**：客户端和 ACP 链路允许重发；服务端在有界去重窗口内通过 `commandId`、`turnId` 和状态机实现幂等。
6. **流式增量可丢、最终状态不可丢**：短暂的 token delta 可以合并；turn 完成、错误、取消、工具调用和权限决策必须可靠落盘。
7. **租户边界先于资源定位**：任何 `sessionId`、`environmentId`、`instanceId` 都必须在认证主体与组织上下文内解析，不能仅凭 ID 访问。浏览器 WS 握手通过 query `activeOrganizationId` 显式传递当前组织，不依赖组织缓存或 `active_org_id` cookie 恢复当前选择。
8. **慢消费者不能阻塞 Agent**：广播与 ACP 读取解耦；连接达到背压阈值后重新同步当前实时 Doc 或断开重连，而不是无限缓存。
9. **投影世代必须有界且可替换**：`load_session` / `create_session` 不得在旧 Y.Doc 上执行 clear + 全量回放；Chat Doc 与 Session Doc 必须以同一个 projection generation 成对替换，确保已删除 CRDT struct 不随切换次数累积。
10. **同步以 generation + state vector 为边界**：连接初始化先协商客户端当前世代和 state vector，仅发送缺失 update；generation 不一致时发送当前世代 replacement。空 state-vector payload 表示客户端没有当前世代状态，不得当作合法 YJS state vector 解码。

### 2.2 控制面与数据面

| 平面 | 请求 | 返回 | 一致性要求 |
|---|---|---|---|
| 控制面 | `create_session`、`load_session`、`send_message`、`cancel_turn`、`permission_response` | Action Ack / Error | 强校验、幂等、可审计 |
| 数据面 | YJS state vector、当前 Doc、incremental update | Chat Doc / Session Doc 更新 | 仅镜像存活 Instance ACP session 的当前状态 |
| Agent 协议面 | ACP command | ACP event | 单会话有序、可取消、超时明确 |
| 生命周期面 | `ensureRunning`、keep-alive、relay 引用计数释放 | instance/session status | 防泄漏、资源有界 |

### 2.3 模块职责

实现位置均为 `packages/chat-channel/src/` 下的相对路径；宿主侧只有 `packages/agent-runtime/src/server/services/chat-channel-bootstrap.ts` 装配单例（`ChatChannelController` 构造器注入，`getChatChannelController()` 惰性单例）与 `packages/agent-runtime/src/routes/acp/index.ts` WS 端点装配。

| 模块 | 实现位置 | 单一职责 | 不应承担 |
|---|---|---|---|
| `ChatChannelController` | `channel/controller.ts` | Chat 域控制面单例组装点：持有 Gateway / ConnectionRegistry / SessionChannel / RelayEventHandler / Broadcaster | 不直接调用宿主服务、不承载协议实现 |
| `Yjs Gateway` | `channel/gateway.ts` + `channel/gateway-sync.ts` + `channel/connection-registry.ts` | 认证、连接限流、generation-aware state-vector 初始同步、协议解码、心跳与背压；open/message/close 生命周期编排；共享 relay 引用计数 | 领域状态变更、Agent 编排 |
| `SessionChannel` | `channel/session-channel.ts` | 将连接绑定至安全上下文和会话频道，路由 Action/Update，`normalizeAction` 服务端补全信封；会话切换时编排 projection replacement | 直接调用 Agent Engine |
| `CommandCoordinator` | `channel/command-coordinator.ts` | Action 校验、`commandId` 幂等、单写约束、会话状态机、命令串行化 | 解析厂商特定 ACP 事件 |
| `ACPChannel` | `protocol/acp-channel.ts` | 入站消息规范化边界：acp-link 私有帧与 JSON-RPC 帧翻译为规范化事件、双格式兼容（`extractJsonRpc` / `extractAcpEvent`） | 持久化 Chat Doc |
| `Translator` | `protocol/translator.ts` | 出站翻译：前端 action → ACP JSON-RPC（`translateSimpleAction`，cwd 由服务端注入）；ACP RPC 请求携带 rpcId | 解析入站事件 |
| `RelayEventHandler` | `channel/relay-event-handler.ts` | 共享 relay 唯一入站消费者；断链（`relay_closed`）触发实例级回收（`terminateLocalDeadInstance` 注入）与本节点实时资源删除 | 业务去重 |
| `EventAggregator` | `state/aggregator.ts` | 将规范化事件聚合为稳定 Y.Doc 投影，节流 token 更新（16ms 合并窗口） | 连接管理 |
| `DocManager` | `state/doc-manager.ts` + `state/chat-writer.ts` + `state/factory.ts` | 维护 generation 成对的 Chat/Session Y.Doc；微批次合并；构造、校验并原子替换干净 projection；装配 generation-aware Redis provider | 处理未经确认的客户端业务写入、在旧 Doc 上 clear 后继续复用 |
| `YjsBroadcaster` | `channel/broadcaster.ts` | 本节点 fan-out、更新合并、state-vector 差量响应、replacement 广播、慢消费者背压（64 KB 阈值） | 业务去重 |
| `Yjs Sync Frame` | `protocol/update-frame.ts` + `transport/ws.ts` | generation-aware update / state-vector / replace 二进制帧；magic/version、标识和 payload 上限校验；旧 generation fencing | 承载 Action 或授权上下文 |
| `Redis Yjs Provider` | `persist/redis.ts` + `persist/snapshot-cas.ts` | active generation 指针、快照 CAS、generation-scoped key/channel、旧世代写入 fencing 与 TTL 回收 | 作为 ACP session 的持久化真相 |
| `SessionLeaseManager` | **占位，不实现**（Q5 评审决策：YJS CRDT 已保证文档一致性，`commandId` 去重承担防重复副作用；`leaseEpoch` 类型占位） | 租约获取、续期、释放与 fencing token | 会话内容存储 |
| `Instance 生命周期` | 编排域 `packages/orchestration`（AgentController + AgentNode/AgentNodeService，见 `docs/arch/20-orchestration-management.md`）；宿主 `ensureRunning`（`packages/agent-runtime/src/server/services/agent-instance-service.ts`）经桥接注入 | Agent 实例复用 / 创建（仅新建时检查并发配额）、共享 relay 连接、空闲回收 | 浏览器会话状态 |

**传输层边界（12-files.md 联动）**：`file_changed` 等文件变更事件**不**经 YJS/relay 通道（本文档广播按 `rcsSessionId` 隔离，禁止全局广播会话数据）——由文件域独立 WS 端点 `/web/file-events` 承载、按 environmentId 路由，见 `docs/arch/12-files.md` §4.3。ACP 会话内的工具事件（如 `read_file` 调用记录）仍走本通道，与文件系统事件互不混流。

## 3. 领域模型与标识体系

### 3.1 聚合与实体

```mermaid
classDiagram
    class TenantContext {
        +organizationId
        +userId
        +roles
    }
    class ChatSession {
        +sessionId
        +rcsSessionId
        +environmentId
        +agentConfigId
        +activeTurnId
        +status
        +version
    }
    class Turn {
        +turnId
        +commandId
        +status
        +startedAt
        +completedAt
        +finishReason
    }
    class Entry {
        +entryId
        +turnId
        +kind
        +role
        +status
        +createdAt
        +completedAt
    }
    class ContentBlock {
        +blockId
        +type
        +ordinal
        +payload
    }
    class ToolCall {
        +toolCallId
        +name
        +status
        +arguments
        +result
    }
    class PermissionRequest {
        +permissionId
        +status
        +options
        +expiresAt
    }
    class AgentBinding {
        +instanceId
        +acpSessionId
        +leaseEpoch
        +status
    }

    TenantContext "1" --> "*" ChatSession : authorizes
    ChatSession "1" --> "*" Turn
    ChatSession "1" --> "1" AgentBinding
    Turn "1" --> "*" Entry
    Entry "1" --> "*" ContentBlock
    Entry "1" --> "*" ToolCall
    ToolCall "1" --> "0..1" PermissionRequest
```

### 3.2 标识规则

- `sessionId`：**同名两义，必须按语境读**。Chat 域（`SessionChannel` / ACP 链路）里它是 ACP 会话标识（`ses_*`），即 `load_session` / `create_session` / `cancel` 的作用目标；RCS 侧不再有独立会话记录表（`packages/agent-runtime/src/services/session.ts`：`agent_session` 表已废弃，会话由 Agent 进程管理、经 relay 透传）。前端路由段 `/agent/chat/{agentId}/{sessionId}` 中的 `sessionId` 只是历史命名，实际承载的是 `instanceUid`（见 §4.1 多实例隔离）。两种语境下它都不作为 YJS 或 relay 的隔离命名空间。
- `rcsSessionId`：由 `createDeterministicRcsSessionId(agentId, userId, instanceUid?)` 确定性生成的前端 Agent 实例标识，前后端共用同一实现（`packages/chat-channel/src/util/id.ts`），格式 `rcs_<base64url(agentId)>.<base64url(userId)>[.<base64url(instanceUid)>]`——第三段的形参名 `sessionId` 是历史遗留叫法，实际传入 `instanceUid`。服务端在建连时用同一函数反推校验（不一致即 `close(4003)`）。它是 YJS Doc、relay handle、广播频道、缓存及会话级资源隔离的唯一命名空间。
- `instanceId`：编排域（AgentController，见 20 号文档）记账的运行实例标识；对外字段名是 `instanceUid`（WS query、`/web/environments/:id/enter` 响应、控制台 API），chat-channel 内部同值字段名为 `instanceId`——两者是同一个值，不得当作两个标识。宿主 `ensureRunning(ownerUserId, agentId, requestedInstanceUid?)` 返回它，gateway 以 `instanceId + userId + rcsSessionId` 建立共享 relay，仅用于命令投递和实例生命周期；不是前端 Agent 实例或 YJS 隔离键。
- `acpSessionId`：Agent Engine 的 ACP 协议会话标识，仅用于 ACPChannel/relay 链接中的会话定位与消息投递；不可充当平台或 YJS 隔离标识。
- 用户自定义会话标题是 Fenix 元数据，不写回 ACP 历史；它按认证绑定的 `rcsSessionId` 与 `acpSessionId` 隔离持久化，并在 Session Doc 重投影时重新叠加。
- `connectionId`：单个 WebSocket 连接标识；仅用于诊断和连接级限流。
- `clientId`：浏览器安装或标签页实例标识；不具备授权能力。
- `commandId`：客户端为一次 Action 生成的幂等键；同一会话内唯一。
- `turnId`：一次用户输入至 Agent 终态的业务生命周期标识。
- `entryId`：时间线项目标识；用户消息、Agent 消息、工具调用摘要、系统事件均可成为 Entry。
- `eventId` / `eventSeq`：持久领域事件的全局唯一标识与会话内单调序号。**类型占位（Q5：事件日志体系不实现）**。
- `leaseEpoch`：会话写入租约的 fencing token，仅用于拒绝失去写权限后的晚到写入；它不参与前端 Agent 实例隔离或 ACP 消息路由。**当前为类型占位（Q5 评审决策：租约不实现，运行时恒为固定值；进程内单写由 CommandCoordinator 队列串行保证）**。

## 4. 端到端流程

### 4.1 建立连接与初始同步

连接建立采用 generation-aware state-vector 握手（`channel/gateway.ts` + `channel/gateway-sync.ts`）：连接配额检查（`YJS_MAX_CLIENTS`）→ 环境解析与授权 → `ensureRunning(ownerUserId, agentId, requestedInstanceUid?)` → `acquireRelay`（共享 relay）→ 打开同一 active generation 的 Chat/Session Doc 并注册广播监听 → 登记客户端（`relayReady = false`）→ 服务端发送 `yjs:sync-request` → 客户端分别返回 generation + state vector → 服务端定向发送缺失 update；客户端 generation 不一致时以空 payload 声明“无当前世代状态”，服务端返回完整当前 projection，客户端按 replacement 处理。握手超时后才兼容性发送当前快照。随后服务端完成 relay `connect` 握手，成功后置 `relayReady = true` 并 flush 有界缓冲中的 Action。（`ensureRunning` 的装配在宿主桥接 `packages/agent-runtime/src/server/services/chat-channel-bootstrap.ts`：`resolveInstanceForOperation` + `ensureInstanceRuntime` 后返回 `instance.id`。）

路由授权后立即启动有界入站分派，并发等待 `Gateway.open`，因此 state-vector 响应可在初始握手期间进入 Gateway；业务 Action 仍由 `relayReady` 守卫缓冲。初始同步的交付证明按 `wsId + generation` 绑定。超时快照未成功投递时保留该连接的恢复记录，只有同代 state-vector 对应的所需文档差量全部成功交接 socket 后才发送 `yjs:sync-complete`；普通实时 update 不解除历史门禁，连接关闭即清理记录。大型 Doc 的同代小差量可以完成恢复，不要求再次发送全量快照。前端失败后保留当前连接轮次、缺失文档及其 generation，允许同连接迟到的显式成功结算；完成证明须覆盖全部缺失文档，且其 generation 与已应用的 DocHub 代次一致。旧连接、普通更新、缺失或错误代次不能解除门禁；换代后旧证明不能与新证明拼接。重试超时只恢复按钮，不改变历史完整性。

路由入站队列以连接共享的 `ws.data` 为身份；Elysia 为每次 `open`、`message`、`close` 创建新的 WS 包装对象，不能用包装对象作为跨回调索引。连接关闭从同一身份释放缓存和预算。

Chat Doc 与 Session Doc 必须属于同一个 projection generation；打开时发现不一致即安全失败，不能组合两个世代继续服务。二进制同步帧由 `protocol/update-frame.ts` 定义，包含 type、magic、version、docName、generation 和 payload。普通 payload 上限由 `MAX_YJS_SYNC_PAYLOAD_BYTES` 定义，为 8 MiB；超过后通过同一认证 WebSocket 分片，每片载荷由 `MAX_YJS_FRAGMENT_PAYLOAD_BYTES` 独立限制为 2 MiB（含分片头），不因超过普通帧上限拒绝恢复；单 frame 的外层防御上限为 9 MiB。

客户端收到 `yjs:sync-request` 后，先声明 `yjs:fragment-support`（version 1），再回传 state vector；服务端在 `relayReady` 前处理能力声明。未声明能力的旧标签页保持明确的超限失败，不能因忽略未知分片而误收成功证明。`fragment` 帧携带原 update/replace 类型、docName、generation、传输 UUID、总长度和连续偏移，接收端收齐后一次应用完整 Yjs update，禁止逐片调用 Yjs。发送与接收每连接累计在途载荷最多 64 MiB，单次传输最长 30 秒；发送逐片执行 64 KiB 背压检查并让出事件循环，连接关闭、文档注销与权威换代释放旧传输。

旧通道的全量快照与 state-vector 差量必须返回投递结果：分片在途只表示等待，全部分片交接 socket 后才能完成初始同步。500ms 仅限制 state-vector 握手，不打断已开始的有界分片传输；同文档已有在途基线时，握手等其结束后重新计算差量。在途 replace 期间的新增量登记定向追赶，避免被后到基线覆盖；初始同步中途换代须对当前成对投影重新握手，最多重启两次，频繁换代关闭连接交给有界重连。超出累计预算或投递失败时，服务端经 `yjs:history-incomplete` 告知缺失 docName、原因与尺寸，客户端展示缺失状态并提供重试；该消息不改变新协议 DOC_BASE 流程。

每轮同步至多一次缺失通知和一次完成通知，各自限制为 4 KiB，允许排在已交付差量之后而不受普通控制帧的 64 KiB 背压跳帧影响，避免差量填充缓冲后丢掉自己的结果通知。成功交接完成通知后才消费恢复记录；发送异常则以 1013 关闭连接交由重连恢复。普通控制帧与文档数据继续执行既有背压限制。

失败恢复须区分容量与传输故障：当前快照确定超限时暂停自动追赶，保留共享动作连接和缺失基线记录；首次超限及后续文档变化合并为每文档每秒至多一次容量重查，所有连接共享快照编码，末次变化也须检查。仍超限则休眠，缩小至预算内则补发完整基线。分片已有片段交付后发生发送失败或超时，服务端须先以 1013 关闭连接，再由新连接重建接收状态，不能在半成品组装上直接另起 update。换代 replace 无论大小或是否强制发送，未交付都须关闭连接，不能以 update 追赶代替权威换代。浏览器主动因非法分片或接收超时关闭时使用允许的 1000，沿用既有原因与有界重连策略。初始及迟到恢复的完成证明均须重新校验当前 Chat、Session 同属本轮 generation，任一缺失或不匹配都不能报告成功。

同一连接、同一文档的在途同步请求复用一个等待任务、完成回调和总时限；重复 state-vector 不得累积保留。等待任务持有的状态向量与分片载荷共用 64 MiB 连接预算，超预算走既有慢连接重连路径；文档注销、换代和连接关闭须立即取消等待任务及其计时器。

连接登记到能力声明之间仍可收到同会话广播；声明支持分片时须将已记录的容量阻塞升级到 64 MiB 并重新检查，不能在首次分片同步成功后仍以旧 8 MiB 上限截断增量。完整基线交付期间的后续变化仍须补齐，不得直接删除恢复记录。

定向 state-vector 差量和 500 ms 超时快照的最终失败均登记缺失基线：`too_large` 沿用容量重查，背压等传输失败沿用完整快照追赶；分片在途和等待旧基线尚不算失败。首次大文档同步与失败恢复共用固定同步边界：基线派发后立即占用同文档的优先等待槽，基线交付后编码一次当前差量，该差量也实际交付后才证明本轮完整。向量计入既有 64 MiB 预算，基线与差量共享 30 秒总期限；差量编码后的实时变化继续后台广播，不能无限延长本轮。固定差量复用发送泵等待末片排水，小差量使用普通 update 帧，大差量继续分片，不把正常缓冲排水误判为失败；无变化不额外发帧，纯删除仍须交付 delete set。该边界的容量或传输失败须保留恢复观察者，不能因第一轮基线成功就提前结算；等待任务按连接和文档合并，重复请求共用完成 Promise，后到的初始同步请求可为既有等待任务补充恢复通知。完整交付后按连接、文档、generation 和恢复请求身份通知初始同步，补齐双文档证明并发送 `yjs:sync-complete`。文档换代、注销和连接关闭会撤销观察者；普通实时增量不能单独解除“不完整”状态。

**新协议可传输不变量**：任何已提交 Doc 的 canonical snapshot 都必须能由空客户端用一帧 `DOC_BASE` 完整重建。存储、实时轮换、历史构建、目录与运行态统一引用 `MAX_DOC_SNAPSHOT_BYTES`（288KiB 数据帧上限扣除最大头与 base64 封装后的 218,100B），启用期由容量 profile 校验；禁止单层调高硬限。历史逻辑对象超过单记录预算时在导入入口拆成自描述 `object_part` 记录，物理记录仍逐条满足上限，逻辑对象按 part 元数据重组。投递分 planned / socket 已交接 / 已应用三态：未交接的回执只结清额度，不得推进基线顺序；被放弃的基线必须回滚 attempt 或换新 attempt 重发。

**新旧协议分流**：`/acp/yjs/:agentId` 的 query `chatSync=1` 声明该连接只消费新同步协议（`syncOnly`）。这类连接跳过上述 `yjs:sync-request`/全量快照握手，不接收旧 Chat/Session Doc 广播，也忽略 legacy `state-vector`；文本 JSON Action（会话切换、取消、权限响应等）与同步 runtime ingress 保持不变。无该标记或 `chatSync=0` 的连接逐字节保持旧全量链路，同一会话允许多个新旧标签页共存。前端旧 Yjs WS 与同步 WS 是两个独立连接：旧连接继续承载动作与非文本文档能力，展示层在同步投影已含文本时只退役未配对的纯文本旧消息，工具、计划、思考与错误仍由旧 Doc 补充。旧通道的删除条件见 `docs/design/2026-10-16-fenix-message-sync-implementation-notes.md` §3.8（需新投影覆盖非文本、持久化跨重启与真实历史契约）。

**建立失败的终态关闭码**（`channel/gateway.ts`，客户端据此决定是否自动重连）：

| 关闭码 | 触发条件 | 客户端行为 |
|---|---|---|
| 4500 | 机器离线（`MACHINE_OFFLINE` / `AGENT_NODE_UNAVAILABLE` 等，宿主 `isMachineOffline` 判定） | 停止自动重连，展示手动重试 UI |
| 4502 | 配置性永久失败（autoStart 关闭 / maxSessions 上限 / launch spec 构建失败，宿主 `classifyPermanentSpawnFailure`） | 停止自动重连（重连不改变失败条件） |
| 4501 | 客户端 keep_alive 超时（页面隐藏等） | 不在后台自动重连，可见时手动重连 |
| 1011 / 1013 | 通用失败 / 连接配额超限 | 可按退避策略重连 |
| 4004 | 环境不存在（env not found，重试相同 URL 永远失败） | 终态，不重试 |

组织上下文缓存只用于加速：缓存读写失败会记录诊断，成员关系仍由身份目录确认；确实没有成员关系时返回空上下文。成员查询失败保留异常，由 YJS、外部 relay 与文件事件 WS 的认证边界记录并以 `1011` 关闭，依赖恢复后可重连。`4003` 只表达真实认证或授权拒绝，不用于暂时性依赖故障。

**locator 校验在建连前完成，4004 只留给不可恢复场景（防无限重连）**：`/acp/yjs/:agentId` 打开时先要求 `instanceUid` 与 `rcsSessionId` 同时存在（任一缺失 → `close(4000, "invalid chat locator")`），再用 `createDeterministicRcsSessionId(agentId, userId, instanceUid)` 反推比对（不一致），并校验环境归属（不属于当前用户/组织）——两者都 `close(4003, "unauthorized")`。4000 不在客户端终态码策略表（`packages/chat-channel/src/transport/ws-close-codes.ts`）里，客户端按非终态自动重连；4003 是鉴权失败终态，新旧聊天传输均停止自动重连，面板提示检查登录状态和当前组织权限后重新进入；4004（`INVALID_REFERENCE`）在策略表内（停自动重连），因此只能用于确定性不可恢复的场景（环境不存在）。历史书签或已回收实例的 `instanceUid` **不会**被忽略后按默认路径继续连接：它原样进入 `resolveInstanceForOperation`，以 `NOT_FOUND` 结束，经机器离线（`isMachineOfflineError`）与永久失败（`classifyPermanentSpawnFailure`）判定均不命中，最终 `close(1011, "spawn failed")`（可重连）。

**共享 relay 语义**：`ConnectionRegistry` 按 `instanceId + userId + rcsSessionId` 管理 `SharedRelay` 引用计数——同组多标签页共享同一 relay handle 与入站监听，引用计数归零才释放（YJS 不变量 8）。首个客户端建立时 `markRelayAttached`（idle 监控附着），并启动 `session/list` 定时轮询（Agent status 到达前不发送，`translateSimpleAction` 注入 cwd 与 rpcId）。

**多实例隔离（实例定位 + Doc 归属，2026-09-23 按实现核对）**：前端 URL `/agent/chat/{agentId}/{instanceUid}` 的第三段是 **`instanceUid`**——控制台经 `/web/environments/:id/enter` 取得，该响应只有 `instanceUid` / `environmentId` / `name` / `status` / `createdAt`，**没有** DB 会话 id 可用。建连时客户端用这同一个值派生 `rcsSessionId`，以 `/acp/yjs/{agentId}?instanceUid=…&rcsSessionId=…` 发起连接；服务端用 `createDeterministicRcsSessionId(agentId, userId, instanceUid)` 反推校验（不一致即 `close(4003)`），再由 `ensureRunning(ownerUserId, agentId, instanceUid)` 定位该实例。

这个确定性 key 同时承担两条性质：

- **多实例隔离**：不同实例 → 不同 `rcsSessionId` → 不同 `chat:{rcsSessionId}` / `session:{rcsSessionId}` Y.Doc，同一 agent 的多个实例不混写。
- **刷新可达**：刷新或新标签页带回同一 `instanceUid` → 同一 `rcsSessionId` → 回到同一份 Y.Doc，而不是重建一份空投影。

宿主的实例面板缓存在当前 `organizationId + userId` 内按 `environmentId + instanceUid` 保留。实例切换只改变可见性，原面板、连接、会话、草稿和滚动位置保持；每个面板继续使用自身的历史窗口和 MCP 数据。单实例重启以 `agent:reconnect` 的 `envId + instanceUid` 精确失效，只有环境级事件省略 `instanceUid`；删除环境释放对应面板，组织/用户变化和宿主卸载释放全部缓存。

侧栏进入实例时，只有 `/web/environments/:id/enter` 成功后才派发 `agent:entered`，目标取响应的 `environmentId + instanceUid`。缓存面板仅在目标匹配且动作连接已断开或进入错误态时重建动作与同步连接，保留面板、草稿和确定性会话标识；已连接或正在连接时忽略通知。该信号不改变终态关闭码的后台自动重连策略，enter 失败不触发重连。

`instanceUid` 只决定 Doc 归属，不决定 ACP 会话：**同一实例内切换 ACP 会话不改 URL、也不改 `rcsSessionId`**，由 `SessionChannel` 调 `docManager.replaceProjection(rcsSessionId, sessionId)` 在同一个 `rcsSessionId` 下整份替换投影（新 generation，见 §4.2）。因此「换实例」与「同实例换会话」是两条不同的路径，前者换命名空间，后者只有投影换代。

```mermaid
sequenceDiagram
    autonumber
    participant UI as Browser UI
    participant YC as YjsWsClient
    participant GW as Yjs Gateway
    participant DM as DocManager
    participant IB as 宿主桥接（ensureRunning / connectAgentRelay）

    UI->>YC: connect(instanceUid, rcsSessionId, auth context)
    YC->>GW: WebSocket upgrade + protocol version（/acp/yjs/{agentId}?instanceUid&rcsSessionId）
    GW->>GW: 连接配额检查 + authenticate + authorize + locator 反推校验
    GW->>IB: ensureRunning(ownerUserId, agentId, instanceUid)
    IB-->>GW: instanceId（复用或新建）
    GW->>IB: connectAgentRelay(instanceId, rcsSessionId)
    IB-->>GW: relay handle（共享，引用计数 +1）
    GW->>DM: open(rcsSessionId) 恢复 active generation 的两份 Doc
    DM-->>GW: Chat/Session docs（同 generation）
    alt 首个客户端
        GW->>GW: 注册两份 Doc 广播监听 + 启动 session/list 轮询
    end
    GW-->>YC: yjs:sync-request(docName + generation)
    YC->>GW: Chat/Session state-vector frame
    alt 客户端拥有相同 generation
        GW-->>YC: 缺失的 yjs:update diff
    else 客户端无当前 generation
        GW-->>YC: 当前 projection update（客户端按 replacement 处理）
    end
    GW->>IB: 发送 connect 握手（远端回传 Agent status）
    IB-->>GW: connect success
    GW->>GW: relayReady = true + flush 缓冲 Action
    YC-->>UI: stores hydrated
```

**约束：**

- `relayReady` 之前 UI 可以读取本地缓存，但不得把会话视为在线可写；客户端 Action 进入有界缓冲。
- 服务端必须先完成两份 Doc 的 generation/state-vector 协商和 relay `connect` 握手，再置 `relayReady` 并处理缓冲 Action。
- 客户端上传的 state vector 只是同步提示，不是业务版本或授权依据；空 payload 仅表示客户端没有请求 generation 的状态，服务端必须使用单参数 `Y.encodeStateAsUpdate(ydoc)`，不能把空数组作为 YJS state vector 解码。
- Chat/Session state-vector 响应必须使用同一 active generation。generation 不一致的 update 不能合并进现有 Doc，客户端必须通过 replacement 换代。
- 协议协商失败应返回稳定错误码并关闭连接，不得静默降级成未知语义。

### 4.2 创建或恢复 Agent 会话

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant GW as Yjs Gateway
    participant CC as CommandCoordinator
    participant IB as 宿主桥接（ensureRunning / connectAgentRelay）
    participant RL as 共享 relay
    participant TR as Translator
    participant DM as DocManager

    B->>GW: load_session(commandId, sessionId)
    GW->>GW: relayReady 后转发（此前缓冲）；load/resume 转发前开启回放窗口
    GW->>CC: handleAction（normalizeAction 服务端补全信封）
    CC->>CC: authz + idempotency + state validation
    Note over GW: ensureRunning 已在 handleOpen 完成；relay 已共享
    CC->>DM: 构造干净的 Chat/Session projection generation
    DM->>DM: 编码校验 + Redis active generation CAS
    DM-->>B: 成对 yjs:replace（同 generation）
    CC->>TR: translateSimpleAction(load_session, cwd, rpcId)
    TR->>RL: ACP session/load（cwd 服务端注入）
    RL-->>CC: loaded(acpSessionId, capabilities)
    CC->>DM: 回放写入新 generation
    DM-->>B: yjs:update(session status/capabilities)
    CC-->>B: action_ack(commandId, committedVersion)
```

- 实例生命周期在连接建立时完成：`ensureRunning(ownerUserId, agentId, requestedInstanceUid?)`（宿主桥接 `packages/agent-runtime/src/server/services/chat-channel-bootstrap.ts` 装配，内部走 `agentInstanceService.resolveInstanceForOperation` + `ensureInstanceRuntime`）先复用运行实例、仅新建时检查并发配额；relay 经 `connectAgentRelay(instanceId, rcsSessionId)` 共享。**load_session 不重复创建实例**。
- `cwd`、environment 与 Agent config 必须由服务端可信数据解析，浏览器不能覆盖（`translateSimpleAction` 注入 `workspacePath`）。
- **会话切换（switch session）**：`SessionChannel` 在转发 `session/load` / `session/new` 前调用 `DocManager.replaceProjection`。它创建共享同一新 generation 的 Chat/Session Y.Doc，只复制跨会话仍有效的 Agent status/capabilities、`sessions` 与 `sessionListLoaded`，不复制旧时间线、活动 turn、权限或问题投影；随后预编码两份 replacement frame，并通过 Redis compare-and-set 发布 active generation。任何构造、编码或 CAS 失败都会销毁候选 Doc，旧 projection 和会话 binding 保持不变。
- **切换确认与输入归属**：`load_session` / `resume_session` 登记 RPC id 和独立的 loading target 后才发送；loading target 只允许该目标的历史回放，不充当 prompt 的发送绑定。成功回执可省略 sessionId，此时沿用登记目标；错误、超时、断开、非法结果或目标不符均不能提交绑定。失败后同目标重试仍会发 RPC。当前活跃频道上已确认的会话可跳过重复 load。页面最后连接断开时，若仍有在途 prompt 或本 relay 实时确认的未结束 turn，保留共享 relay、回执归属及频道绑定直到回复收口；只有 turn 终态且 prompt 回执全部结算后才释放，实例停止与服务关闭强制回收。空闲时释放 relay、命令绑定和定时器，但成功 load/new 的确认凭据随内存投影保留；刷新后仅在 user、environment、instance、ACP session、`serverEpoch + runtimeGeneration`、主服务按需观察的 Agent 子进程连续性凭据和原 Chat/Session 投影均匹配时恢复确认绑定并跳过 RPC，不换代、不清空活动 turn。凭据通过弱引用依附内存 Session Doc，不写入 Redis；连续性观察器归运行实例所有，不随页面租约归零释放；子进程断连轮换凭据，物理 relay 关闭时注销。运行身份或连续性凭据缺失/变化、投影重建/换代、Agent 断连均要求重新加载。单独的 locator、持久投影或时间线不能证明当前 runtime 已加载；仅有 locator 的首次 prompt 返回 `ACTION.VERSION_CONFLICT`，确认 load 后才允许发送。
- **排队命令身份**：每条命令保留发起连接和提交时的会话代次，出队后从逻辑频道的已确认绑定解析目标。切换前排队或切换期间提交的会话输入返回 `ACTION.VERSION_CONFLICT`，由调用方重新确认输入；无效动作不能覆盖其他命令的连接身份。RPC 响应处理在每个异步提交点复核同步代次，旧回执不能改写新投影或绑定。
- **跨进程投影换代**：`replaceProjection` 只能触达本进程连接；其他节点上的 legacy 连接由 `LegacyGenerationWatcher` 每 2 秒复核 Redis active generation，重载本地 Chat/Session 投影后强制广播成对 replace 帧。不得关闭 legacy 动作 socket：它可能正是 `load_session` 的调用方，关闭会释放共享 relay 让命令失败。
- **陈旧窗口不落库**：同步连接的用户消息与 legacy `registerUserMessage` 在写入前复核 active generation；世代已过期则丢弃并让连接换代，不能把新会话的消息静默写进旧 generation。ACP 增量与广播保持每帧零 Redis I/O。
- **禁止 clear + replay 复用**：YJS 是基于 struct store 的 CRDT；在旧 Doc 上删除内容再回放并不会得到物理上的干净文档，反复切换会让 `encodeStateAsUpdate` 随历史 tombstone/struct 单调膨胀。会话切换必须换代，不得恢复旧的 `clearChatDocContent` / `clearSessionDocContent` 流程。
- **多标签页原子可见性**：服务端向同一 `rcsSessionId` 广播两份相同 generation 的 replace frame；前端 `DocHub` 先 staging，只有 Chat/Session 均到齐才同时交换 Y.Doc 并通知 hooks 重新绑定。单边 replacement 不得暴露“新 Chat + 旧 Session”的混合状态。
- **回放窗口**：load/resume 转发时开启，首条更新前保留 `REPLAY_WINDOW_MS`（10s）最长等待；收到当前会话的 `session/update` 后，每条更新重置 `REPLAY_IDLE_MS`（200ms）静默计时，成功回执也启动该计时以覆盖零历史。静默不得超过当前最长等待期限；显式 `session/replay_complete` 可立即结束。收口先提交尾部批次，再将回放 turn 与 `replayState` 标记为完成；重连恢复已有时间线时跳过重复合成。
- **实时回复刷新展示**：前端收到当前 scope 的 `presenting=responding`，且本轮 `yjs:sync-complete` 确认 Chat/Session Doc 均已应用同一 generation 后，同步基线齐备即可按帧提交已恢复的消息；后续流式增量不得重置首次提交计时。WebSocket open 不构成初始交付证明，新连接作废旧证明。历史回放仍等待服务端完成信号及前端尾批静默，不以实时输出暂停作为刷新恢复条件。
- **用户消息会话级写入**：`registerUserMessage` 成功后经 `SessionChannel` 的会话级入口扇出到该 `rcsSessionId` 的全部同步连接；动作 socket 通常没有同步 runtime，不得只写发起连接，也不重新启用 Agent 回显。attach 窗口内入队的消息在首个 HELLO 建立基线后补水；写者按 `entryId + 内容槽` 对已提交记录与新写者本地待提交集合去重，覆盖写者交接、多标签与重复 `turnId`。
- **未配对用户消息不可退役**：合并器只有在 `turnId + entryId` 或等价稳定身份证明覆盖后才能删除旧用户消息；“sync 存在任意文本”不构成覆盖证明。分页缺段时保留新投影合并正文兜底。
- **工具分段 entry 保留完整旧结构**：旧展示模型把含工具的助手 entry 拆成 `entryId` / `entryId#1`，新投影只能表达合并正文；合并器遇到分段 entry 时保留全部旧段与工具顺序，不用“任一 sync 文本”删除后续段。
- **有序工具边界标记**：实时写入在工具首次可见帧（含终态首帧）、文本 barrier 后向 content Doc 追加 `kind: "tool_boundary"`，沿用载荷 `{ toolCallId, ordinal }`，不改数据库 schema 或 wire frame 版本；历史导入按 `blockOrder` 编号。边界身份为 `(entryId, toolCallId, ordinal)`，ordinal 是 entry 内跨 run 的工具 occurrence 序号，不是正文段序号。写者可用内部 `boundaryOrdinal` 区分同名 occurrence，同一 occurrence 重放幂等；没有源 occurrence 的旧输入仍按该 entry/tool 首次出现判重，不据此承诺同名新调用可区分。重建索引覆盖当前 generation 入口闭包、分页目录全部可达内容块（含 sealed 历史和实时轮转块）及 active 内存态，读取 canonical + 连续 tail，从历史最大 ordinal 续接；不扫描其他 generation/不可达块。投影携带 `entryBaseId`、`entryBoundaryOrdinal`（正文段序号）、`entryBoundaryMarkerOrdinal`（段前 run 尾工具 occurrence）、`entryBoundaryToolId`、`entryBoundaryCount`、`entryBoundaryIssue`。缺口、重复 ordinal、未知工具或旧侧已锚定边界/正文段超前时显式 `incomplete-markers`，不能仅凭子串包含声明完整。旧数据无 marker、旧客户端跳过未知 kind 的场景只保证正文与工具不丢，精确顺序不保证。
- **工具前文本位与降级保真**：旧投影的工具前文本不得被新投影整段顶替；缺首/中/尾段也不得以等待旧侧追平为由隐藏正文。有完整边界时以本 entry 内工具 occurrence 定位 run 尾；正文 ordinal 0 若 `entryBoundaryToolId` 非空，仍放在该工具之后，只有空值才在第一个工具之前。缺 marker/无锚点/完整性冲突通过 `onDegraded` 显式报告，不跨未知工具猜顺序。fallback 对纯正文可合为一条；存在 thought/error 时保留原助手段、全部 chunk 的交错顺序及每条 error，缺失正文补到原 message chunk 槽位，用户/工具/plan 原位置保留。旧侧完整正文超前时不得被较短同步正文覆盖；合成段 id 和通用合并中重复工具的 occurrence key 必须稳定唯一，纯空白正文不得丢弃。以上精确顺序仅适用于具备可校验边界与旧侧锚点的场景，不是无条件保证。
- **写者租约按 scope 续租**：空闲期由 runtime tick 续租；过期后重新竞争新 epoch 并从已提交状态重建。入口停写必须由宿主关闭同步连接（可重试码）让客户端重建，不能只写服务端日志。
- **工具/权限终态回收**：`completed|complete|done|failed|error` 与权限 `resolved` 先提交终态索引/描述符，再同批移出运行态实体；内容 Doc 达到软水位时先封口轮换，避免累计完成次数撑停入口。私有 `tool_call_result` / `tool_call_error` 帧即使不携带 `status`，也必须按帧类型收口为终态；工具原始输入输出仍由旧通道承载，不在本投影范围。
- 能恢复既有 `acpSessionId` 时优先恢复（从 Session Doc `session.sessionId` 反查 binding）；恢复失败应显式进入 `degraded` 或创建新绑定，且记录原因，不得伪装为原会话连续。
- Agent capability 未确认前，相关 Action 必须拒绝或排队在有界队列中。

### 4.3 发送消息与流式响应

前端发送动作的 ACP 会话目标只读取 Session Doc 的 `session.sessionId`。`agent.acpSessionId` 是最近一次 Agent status 的 locator，随 Agent 状态跨投影换代保留，可能仍指向旧会话，不能作为 create/load 成功后的动作目标。

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant CC as CommandCoordinator
    participant DM as DocManager
    participant TR as Translator
    participant RL as 共享 relay
    participant EA as EventAggregator
    participant AG as Agent Engine

    B->>CC: send_message(commandId, clientMessageId, content)
    CC->>CC: authz + schema/size validation + dedupe
    CC->>CC: commandId 幂等 + 单活动 turn 校验（租约占位）
    CC->>DM: 写入用户 entry + 开启 turn（服务端单写）
    DM-->>B: yjs:update(user entry + running turn)
    CC-->>B: action_ack(commandId, turnId, committedVersion)
    CC->>TR: translateSimpleAction(send_prompt, cwd, rpcId)
    TR->>RL: ACP session/prompt
    RL->>AG: ACP session/prompt
    loop streaming
        AG-->>RL: message/tool/status delta
        RL-->>EA: normalized ACP event(turnId)
        EA->>EA: validate order + coalesce within budget
        EA->>DM: apply normalized ACP state batch
        DM-->>B: yjs:update(agent entry deltas)
    end
    AG-->>RL: turn terminal event
    RL-->>EA: completed/error/cancelled
    EA->>DM: apply turn terminal state
    DM-->>B: yjs:update(final entry + terminal status)
```

**提交点：**服务端确认用户消息已成功投递到当前 Instance ACP session 后，才向 Y.Doc 写入对应状态；否则重试可能产生“Agent 已执行但 UI 无记录”的幽灵 turn。终态以当前 ACP session 返回的数据为准；实例 ACP session 已断链时不得从旧 Y.Doc、快照或历史事件推断终态。

**流式合并策略：**

- 文本 delta 在固定时间窗或字节阈值内合并，减少 YJS transaction 和广播次数。
- 工具调用状态、权限请求、错误和 turn 终态立即 flush，不参与延迟合并。
- 每个 flush 只修改对应 `entryId/blockId`，避免重写整个消息数组。
- 最终状态以当前 Instance ACP session data 为准；客户端发现 gap 或 hash/version 不一致时，重新同步当前实时 Doc，不得请求或应用旧快照。

### 4.4 取消生成

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant CC as CommandCoordinator
    participant TR as Translator
    participant RL as 共享 relay
    participant DM as DocManager

    B->>CC: cancel_turn(commandId, turnId)
    CC->>CC: authorize + dedupe + validate active turn
    CC->>DM: turn → cancelling（状态机权威）
    CC->>TR: translateSimpleAction(cancel, sessionId, rpcId)
    TR->>RL: ACP session/cancel（携带目标 sessionId，精确路由）
    alt Agent 确认取消
        RL-->>CC: cancelled
        CC->>DM: turn → cancelled（终态）
    else 超时（10s 兜底）或连接丢失
        CC->>DM: turn → interrupted（终态，取消超时兜底）
        CC->>CC: quarantine late events by turn state
    end
    DM-->>B: yjs:update(terminal status)
```

取消是状态迁移而非简单断开连接。任何晚到的 delta 都必须依据 `turnId + terminal state` 被丢弃并计量（`leaseEpoch` 为类型占位，Q5）。

### 4.5 断线重连、多标签页与跨节点

```mermaid
sequenceDiagram
    autonumber
    participant C1 as Tab A
    participant C2 as Tab B
    participant N1 as Service Node A
    participant R as Redis PubSub
    participant N2 as Service Node B

    C1->>N1: attach rcsSessionId + state vectors
    C2->>N2: attach same rcsSessionId + state vectors
    N1->>R: subscribe(rcsSessionId channel)
    N2->>R: subscribe(rcsSessionId channel)
    N1->>N1: 本地投影 ACP session data → Y.Doc（当前节点写入者）
    N1->>R: publish(rcsSessionId, update)
    R-->>N2: update notification（Redis provider 订阅）
    N2->>N2: applyUpdate 到本地 Y.Doc
    N2-->>C2: yjs:update
    C1--xN1: network lost
    C1->>N2: reconnect + state vectors
    alt Instance ACP session 仍存活
        N2->>N2: 从 Redis 加载 / 恢复当前 Y.Doc
        N2-->>C1: current Doc
    else Instance ACP session 已断链
        N2->>N2: clear rcsSessionId real-time resources
        N2-->>C1: session_not_live
    end
```

- 多标签页共享同一 `rcsSessionId` 的实时 Y.Doc，但每个连接拥有独立流控和 awareness；一个慢标签页不能拖慢其他连接。
- Awareness 是短暂在线信息，不落持久状态，不参与业务决策。
- 浏览器连接断开只释放该 `connectionId` 的连接级资源；只要对应 Instance ACP session 仍存活，服务端继续持有该 `rcsSessionId` 的 Y.Doc。
- Instance ACP session 断链或实例被回收时，服务端删除其 `rcsSessionId` 的 Chat Doc、Session Doc、relay handle、广播订阅与热缓存；后续建立新实例时创建新的实时投影，不恢复旧 Y.Doc。

## 5. YJS 数据结构设计

### 5.1 文档拆分

实时层按 `rcsSessionId`（由 `instanceUid` 确定性派生，见 §3.2 / §4.1）命名两份独立 Y.Doc；RCS 侧没有会话记录表（会话真相在 Agent 进程，经 relay 透传后投影进 Session Doc），因此 `rcsSessionId` 是重连、刷新与隔离期内的唯一寻址键：

| Doc | 名称 | 内容 | 生命周期 |
|---|---|---|---|
| Chat Doc | `chat:{rcsSessionId}` | 消息时间线、内容块、工具调用、turn 投影、`projectionGeneration` | 与当前 projection generation 一致；会话切换时整份替换 |
| Session Doc | `session:{rcsSessionId}` | 会话元信息、Agent 状态、能力、活动 turn、同步版本、`projectionGeneration` | 与 Chat Doc 同 generation；会话切换时成对替换 |

拆分的原因是隔离高频内容流与低频控制状态，降低订阅和同步成本。两份 Doc 都是 Instance ACP session data 的实时镜像，不是持久化恢复源；跨文档更新按 ACP 会话内事件顺序应用，不依赖 YJS 跨 Doc transaction。

`projectionGeneration` 是 projection group 的 fencing token，而不是 schemaVersion 或业务版本。Chat/Session 两份 Doc 必须共享同一个 generation；Redis active-generation 指针、Pub/Sub channel、快照 key、WS frame 和前端 DocHub replacement 都以它为一致性边界。旧 generation 的晚到 update、快照 CAS 和 publish 必须被拒绝。

### 5.2 Chat Doc schema

当前结构版本 `CHAT_DOC_SCHEMA_VERSION = 2`（`packages/chat-channel/src/schema.ts`，真相来源）：

```ts
interface ChatDocRoot {
  schemaVersion: number;
  projectionVersion: number;
  entryOrder: string[];
  entries: Record<string, ChatEntry>;
  toolCalls: Record<string, ToolCallProjection>;
}

interface ChatEntry {
  entryId: string;
  turnId: string | null;
  kind: "message" | "tool" | "system";
  role: "user" | "assistant" | "system";
  status: "pending" | "streaming" | "completed" | "cancelled" | "error";
  authorUserId: string | null;
  createdAt: string;
  completedAt: string | null;
  blockOrder: string[];
  blocks: Record<string, ContentBlock>;
  error: PublicError | null;
}

type ContentBlock =
  | { blockId: string; type: "text"; text: string }
  | { blockId: string; type: "reasoning"; text: string; visibility: "summary" | "hidden" }
  | { blockId: string; type: "tool_call"; toolCallId: string }
  | { blockId: string; type: "resource"; resourceId: string; mediaType: string; name: string };

interface ToolCallProjection {
  toolCallId: string;
  turnId: string;
  name: string;
  status: "pending" | "awaiting_permission" | "running" | "completed" | "error" | "cancelled";
  arguments: JsonValue | null;
  result: JsonValue | null;
  publicError: PublicError | null;
  permissionId: string | null;
}
```

物理映射建议：

- 根对象、`entries`、`blocks`、`toolCalls` 使用 `Y.Map`；顺序索引使用 `Y.Array<string>`。
- 流式文本使用 `Y.Text`，避免每个 token 替换完整字符串。
- 大型二进制、附件和超大工具结果只保存受授权的资源引用，不嵌入 Y.Doc。
- **资源引用语义（12-files.md 联动）**：`resource` ContentBlock 保存的是**路径字符串引用**（上传走 `/web/environments/:id/fs/*` 文件 API），不是内容快照；上传成功与消息引用**无事务**——"文件已传但消息引用失败"可发生，引用由服务端渲染时按路径校验（404 时资源块展示为缺失）。上传与文件变更事件见 `docs/arch/12-files.md` §4。
- `entryOrder` 与 `entries` 分离，便于稳定定位、局部更新和未来分页。
- 删除采用领域 tombstone 或保留删除事件；不要由客户端物理删除权威记录。

### 5.3 Session Doc schema

当前结构版本 `SESSION_DOC_SCHEMA_VERSION = 5`（v3 新增根级 `sessions` 投影位；v4 新增根级 `periTasks` 投影位；v5 新增根级 `userInputQueue` 投影位。`loadSessionDoc` 以 schemaVersion 判空触发幂等补结构，Redis 旧快照恢复后自动补齐）：

```ts
interface SessionDocRoot {
  schemaVersion: number;
  projectionVersion: number;
  session: {
    sessionId: string;
    title: string | null;
    status: "initializing" | "ready" | "running" | "degraded" | "closed";
    environmentId: string;
    agentConfigId: string;
    activeTurnId: string | null;
    activeTurnStatus: "accepting" | "running" | "awaiting_permission" | "cancelling" | "cancelled" | "interrupted" | "failed" | "completed" | null;
    activeTurnUpdatedAt: number | null;
    createdAt: string;
    updatedAt: string;
  };
  agent: {
    instanceId: string | null;
    acpSessionId: string | null;
    status: "offline" | "starting" | "initializing" | "ready" | "busy" | "error";
    capabilities: Record<string, boolean>;
    lastActivityAt: string | null;
    publicError: PublicError | null;
  };
  pendingPermissions: Record<string, PermissionProjection>;
  sessions: Record<string, SessionSummaryProjection>;
  /** Peri 待发送队列（steer）投影；结构缺失/未协商时读取侧返回 enabled=false 回退旧路径 */
  userInputQueue: {
    /** 能力协商结果（会话绑定后按 status 的 capabilities 补拉快照时写入） */
    enabled: boolean;
    /** peri 队列代号；换代即整体清空 items（peri 队列不跨进程持久，不得留幽灵待发送项） */
    generation: string | null;
    /** 单调递增；乱序或回退的快照一律丢弃 */
    revision: number;
    /** 当前 steer run 身份，与 user_input_run_started 的 request_id 同源（见 §8.1） */
    activeRequestId: string | null;
    /** Y.Array<Y.Map>：inputId / content（有界可展示文本，图片只有占位标记）/ originalDraft / state */
    items: unknown[];
  };
}

interface PermissionProjection {
  permissionId: string;
  turnId: string;
  toolCallId: string | null;
  title: string;
  description: string | null;
  options: Array<"allow_once" | "allow_session" | "deny">;
  status: "pending" | "resolved" | "expired";
  expiresAt: string;
  /** 决议结果：CAS 迁移成功后写入（allow/deny）；expired 不写保持 null。前端据此展示 approved/denied */
  decision: "allow" | "deny" | null;
}

interface SessionSummaryProjection {
  sessionId: string;
  title: string | null;
  updatedAt: number | null;
  lastMessageAt: number | null;
  // 其他 agent 侧会话摘要字段（session_list 响应投影，全量同步幂等）
}
```

- 活动 turn 以 `session.activeTurnId` / `activeTurnStatus` / `activeTurnUpdatedAt` 三个平铺键投影（无嵌套对象，物理结构与 `state/chat-writer.ts` `setActiveTurn` 一致），前端由 `turnStatus` 派生展示状态；`session.status`（`SessionDocStatus`）保留为会话级生命周期状态（如输入可用性判定），与 turn 状态正交（Turn 状态机见 §8.1）。
- `sessions` 是 agent 级会话列表投影：`session/list` 轮询（10s）响应全量同步（幂等），响应中不存在的旧条目被删除（agent 侧删除可自愈）。
- 空列表响应保留既有摘要，避免 Agent 重启恢复期间丢失标题；`session/delete` 成功回执直接按 ID 移除摘要和持久标题，同一 Doc 生命周期内的迟到旧列表不得恢复已删除条目。删除失败保留原投影，其他空会话和当前绑定不受影响。
- `organizationId`、完整授权规则、密钥、内部错误、原始凭证和机器连接信息不得进入 Y.Doc。租户上下文由服务端连接绑定提供，而不是由文档字段声明。

### 5.4 Schema 演进

历史导入的 `text_part` / `tool_boundary` 记录保留源条目的 `entryId` 和 `role: "user" | "assistant"`，角色随每个切片写入 content Doc，与去重身份分离。前端优先使用明确角色；没有角色字段的实时记录继续遵循 `:user` / `:assistant` 写入身份契约，不能用该后缀推断 callback 等历史条目的角色。新旧投影合并仅允许同身份或完整正文匹配的覆盖证明，跨身份的正文子串关系不能退役旧回复。同步 store 是内存投影，服务重新发布后从旧 Chat Doc 重建历史记录，无需数据迁移。

- `schemaVersion` 描述结构版本，`projectionVersion` 描述当前 Instance ACP session data 已镜像到 Y.Doc 的进度，两者不可混用。
- 服务端升级实时 schema 时，应为仍存活的 Instance ACP session 以兼容方式更新 Y.Doc（实现为 `state/factory.ts` / `chat-writer.ts` 的幂等结构初始化：旧结构或空 Doc 补齐新骨架，不破坏已存在的同版本结构）；客户端只能消费服务端声明支持的版本。
- 更新必须做到"旧客户端忽略未知字段仍安全"。**schema 切换为一次性切换、无兼容窗口（Q4 评审决策）：Y.Doc 是实时镜像而非持久资产，前后端同仓库同步发版，不做双读双写**；旧字段（`agentInfo` / `chatMeta` / `connection` / `permissions` / `capabilities` / `tokenUsage` / `messages` / `streaming` / `tools` / `artifacts` / `structuredMessages`）全部删除。`modelState` / `modeState` / `availableCommands` 属会话级元数据，以新结构投影到 Session Doc `session` map（models/modes 来自 session/new、load 响应，命令列表来自 `available_commands_update` 通知，见 `state/aggregator.ts` `applySessionControl`）。旧 Chat Doc 的 `sessions` 字段一并删除；Session Doc 当前 `sessions` 投影位（v3）是新的 agent 级会话列表，与旧字段同名不同义。
- Doc 更新失败时仅将当前实时链接标记为 `degraded` 并报警；实例 ACP session 仍是权威状态，重连或新建实例时不得依赖旧 Y.Doc 继续写入。

### 5.5 Projection generation 与 Redis 持久化

Redis 中每个 `rcsSessionId` 有一个 projection-group active generation 指针。Chat/Session 快照和 Pub/Sub channel 都带 generation：

```text
yjs:active-generation:{rcsSessionId} -> generation
yjs:{docName}:{generation}          -> YJS snapshot
yjs:{docName}:{generation}:updates  -> generation-scoped Pub/Sub
```

- 首次打开以 `SET NX` 初始化 active generation；重启或其他服务节点读取相同指针，从同一 generation 恢复两份 Doc。
- replacement 以 compare-and-set 发布新 generation。只有仍持有 expected generation 的调用方能成功，避免两个实例并发切换后各自成为权威。
- 快照 CAS 同时监视 snapshot key 和 active-generation key；旧 provider 即使在 destroy 时 flush，也不能写入或发布到新 generation。
- replacement 成功后旧 generation 不再活跃，通过滑动 TTL 自然回收；禁止把旧快照 merge 回当前 Doc。
- Chat/Session 候选 Doc、replacement frame 编码与尺寸校验必须在 active-generation CAS 前完成；失败时销毁候选资源，不能先交换内存引用再尝试广播。

### 5.6 WebSocket generation 帧与前端换代

`protocol/update-frame.ts` 定义 generation-aware 二进制帧：`update`、`state-vector`、`replace` 和经能力协商的 `fragment`。该帧格式使用双字节 magic + version，与旧 update 帧明确区分；出现新 magic 但版本不支持或帧不完整时直接拒绝，不降级成 legacy 解码。分片严格验证总量、偏移、传输身份和代次，异常或超时关闭连接重新握手；尚有同代分片未收齐时暂存 `yjs:sync-complete`，重组并应用后再向上交付，避免将后台追赶误判成初始同步缺片。

前端 `DocHub` 维护每个 docName 的当前 generation，并丢弃旧 generation 的晚到 update。收到 replacement 时，Chat/Session 分别暂存；相同 generation 的两份 update 都验证并应用到候选 Y.Doc 后，才原子交换共享 doc pair、销毁旧 Doc，并通过 replacement version 促使 `useChatState` / `useSessionState` 重绑。该边界保证 UI 不观察到跨 generation 的混合视图。首次连接没有本地代次时只做初始装载，不递增 replacement version；半帧暂存期间任何 update 都不落地。

**服务端权威换代**：`replaceProjection` 必须在服务端同时处理该 `rcsSessionId` 下所有已挂载的同步 runtime 与 legacy 连接：同步 runtime 以 `1012` 非终态关闭并由客户端按新 active generation 重绑 store；legacy 连接收到强制 replace 帧（绕过 64KB 背压门禁，动作调用方不被关闭以免释放共享 relay）。不能依赖 best-effort 的普通广播。`load_session`、`resume_session` 与 `create_session` 走同一换代路径；新连接的 store binding 必须经 `openChat` 复核 Redis active generation，不能信任进程内旧 Doc。事件入口只接受与当前 store binding 一致的 generation，旧代次事件不得写入新会话。

跨进程换代不触碰其他节点的内存 Doc：已挂连接按有界周期（2s）复核共享 Redis active generation，失配即失效重连；不得对每个事件做 Redis I/O。

同步连接进入 `error` 终态时，前端撤销该投影的覆盖资格并切回旧通道，不得继续用失效投影压制旧通道的新问答。旧通道自身历史不完整（`historyRecovery` 非空）时禁止继续发送并保留唯一的历史恢复入口。发送保护继续按既有完整性规则执行，展示策略不参与授权发送。

同步故障只有在当前组织、实例、会话和投影匹配，当前连接的两份 Doc 经同代 `onSyncComplete` 验证、ACP session 就绪、投影已绑定且回放/hydrate 结束、没有历史缺失或发送阻断后，才只留控制台诊断。接管未确认时显示中性状态；真实终态、认证和操作失败继续反馈。旧连接、会话切换和换代不能复用证明。`1011` 仍是同步 transport 的终态关闭，不因展示静默而增加重连或改变底层错误。

顶部的连接与 Agent 故障持续显示到恢复或其权威投影清除，只有操作提示允许手动关闭或自动消失；近期关闭的 Error ID 在当前会话内去重。操作提示来源只在本标签页发送命令时建立，在途来源保留到结算，已结算来源有界保留；未知或已淘汰命令的迟到错误不得归属当前会话。`SYNC_FAILED` 只有在主同步就绪且 hydrate 结束、当前旧通道完整基线与会话也健康时才清除，单独连接成功或旧基线完成不构成恢复。

## 6. ACP 到 YJS 状态聚合

**ACPChannel（`protocol/acp-channel.ts`）是唯一协议边界**：acp-link 私有帧（`agent_message_chunk` / `agent_thought_chunk` / `prompt_complete` 等）与 JSON-RPC `session/update` 帧在此边界内规范化为统一事件（Q6 主服务侧翻译，acp-link 与 Agent 部署零改动）；聚合层（`state/aggregator.ts`）只消费规范化事件，是唯一允许把 Agent 运行时数据写入 Y.Doc 的边界。它只消费**当前存活的 Instance ACP session data**，将其转换为前端可消费的稳定状态；浏览器、旧实例、已解绑 ACP session 和未通过校验的协议帧都不能直接修改 YJS。

### 6.1 模块边界与交接契约

```mermaid
flowchart LR
    subgraph Main["主服务"]
        Auth["认证 / 授权"]
        Runtime["实例生命周期\ninstanceId"]
        Binding["可信 binding\nrcsSessionId ↔ instanceId ↔ acpSessionId"]
        Auth --> Runtime --> Binding
    end

    subgraph ACPServer["packages/chat-channel（协议 + 聚合 + 控制面）"]
        Relay["relay 监听\nchannel/relay-event-handler.ts"]
        Parse["ACPChannel 规范化\nprotocol/acp-channel.ts"]
        Aggregate["状态聚合\n按 rcsSessionId\nstate/aggregator.ts"]
        Doc["Y.Doc 写入 / 广播\nstate/doc-manager.ts + channel/broadcaster.ts"]
        Relay --> Parse --> Aggregate --> Doc
    end

    Binding -->|"已连接 relay + binding"| Relay
    Binding -.->|"撤销 binding → 停止 / 清理"| Relay
    Doc --> Browser["同 rcsSessionId 的浏览器连接"]
```

主服务只管理可信 binding 与实例生命周期（`packages/agent-runtime/src/server/services/chat-channel-bootstrap.ts` 装配包内控制器）；`packages/chat-channel` 是唯一的 ACP 解析和 YJS 投影边界。

### 6.2 输入、路由与输出

```mermaid
flowchart LR
    A["Agent ACP 帧\nsession/update + acp-link 私有帧"] --> B["ACPChannel\n规范化（私有帧 → 事件）"]
    B --> C{"可信 binding\nacpSessionId → rcsSessionId"}
    C -->|"有效且实例存活"| D["EventAggregator\n规范化与有界聚合"]
    C -->|"缺失、失效或实例断链"| X["丢弃，不写 YJS"]
    D --> E["DocManager\n单次 Y.Doc transaction"]
    E --> F["Chat Doc / Session Doc"]
    F --> G["YjsBroadcaster / relay\n同 rcsSessionId 连接"]
```

1. `ACPChannel`（`protocol/acp-channel.ts`）先使用既有 `extractJsonRpc()` 兼容原始 JSON-RPC 与包裹格式（`{ type, payload: { jsonrpc: "2.0", ... } }`）；随后把 acp-link 私有帧（`agent_message_chunk` / `agent_thought_chunk` / `prompt_complete` / `tool_call_*` / `permission_*` 等）翻译为规范化事件（Q6）。聚合层只消费规范化事件，**不接受私有帧类型**。
2. 事件类型从规范化事件读取（`session/update` 语义：增量、内容块、终态），文本内容通常位于同一 `update.content`。不得把 `sessionUpdate` 自身当作文本。
3. **出站翻译边界**：`Translator`（`protocol/translator.ts` `translateSimpleAction`）把前端 action 翻译为 ACP JSON-RPC（`session/prompt` / `session/cancel` / `session/load` / `session/resume` / `session/new` / `session/list` / `permission` 响应等），`cwd` 由服务端按已认证 environment 注入，`rpcId` 由连接持有者分配（避免消息被当作 notification）；`cancel` 携带目标 `sessionId`，dispatcher 据此精确路由。
4. `acpSessionId` 只能在服务端维护的、当前 Instance ACP session 的 binding 中反查 `rcsSessionId`。浏览器提供的 `rcsSessionId`、ACP 帧携带的任意额外上下文字段均不能覆盖该 binding。（实现：`channel/relay-event-handler.ts` 在投递前校验帧携带的 sessionId 与 binding 一致，不一致直接丢弃。）
5. 聚合后的状态仅写入 binding 对应的 `chat:{rcsSessionId}` 与 `session:{rcsSessionId}`。`acpSessionId` 只用于协议投递，不能成为 YJS Doc 名称、广播频道或缓存键。
6. binding 不存在、已解绑、Instance ACP session 已断链，或 `rcsSessionId` 的实时资源已删除时，立即丢弃事件；不得重新创建旧 Doc，也不得缓存给未来实例使用。

### 6.3 规范化状态映射

聚合器将各 Agent 的 ACP 差异转换为有限的前端状态，保留展示与交互所需字段，过滤内部实现信息、Machine 信息、密钥、原始工具参数和内部错误。

| 规范化事件（`session/update` 语义） | YJS 写入位置 | 聚合规则 |
|---|---|---|
| Agent 文本增量 | Chat Doc 的当前 assistant `Y.Text` | 追加到当前 `entryId/blockId`；没有活跃 assistant entry 时创建一个 |
| 思考/推理增量 | Chat Doc 的 reasoning block | 按产品可见性写入 `summary` 或 `hidden`，不得把隐藏内容发送给无权客户端 |
| 工具调用开始、更新、完成 | Chat Doc 的 `toolCalls` | 按 `toolCallId` upsert；结构化状态立即同步，超大结果仅保留受授权资源引用 |
| 权限请求、解决或过期 | Session Doc 的 `pendingPermissions` | 按 `permissionId` upsert；选项、状态和过期时间由服务端规范化；决议结果写 `decision` |
| Agent status、capabilities、session info | Session Doc 的 `agent` / `session` | 覆盖当前状态；能力未确认前保持不可用 |
| `session/list` 响应 | Session Doc 的 `sessions` | 全量同步（幂等，10s 轮询）；响应中不存在的旧条目删除（`state/session-list.ts`） |
| turn 完成、失败、取消或中断 | Chat Doc entry 与 Session Doc 活动 turn | 终态立即写入，清除活动 turn（`session.activeTurn*` 平铺键置空），之后的同 turn 增量直接丢弃 |

映射必须是幂等的：重放同一 ACP 帧不应重复创建 Entry、工具调用或权限请求。聚合器以 `turnId`、`entryId`、`toolCallId`、`permissionId` 和终态状态机确定写入目标；缺少必要关联信息的帧拒绝投影并记录脱敏诊断。

### 6.4 顺序、微批处理与事务边界

- 同一 `rcsSessionId` 的 ACP 帧按收到顺序进入独立有界缓冲区，绝不与其他 `rcsSessionId` 混批。
- 文本与 reasoning 增量可在固定时间窗或字节阈值内合并；单个批次通过一次 Y.Doc transaction 写入，减少 `yjs:update` 与渲染压力。
- 工具状态、权限、Agent status、错误、turn 终态及 Instance ACP session 断链是控制类更新：先 flush 当前内容批次，再立即写入，保证用户看到的状态不倒退。
- 批次达到大小上限、等待超时或 YJS 背压时立即 flush；广播失败只影响连接传递，不能阻塞 ACP 读取循环。
- 不对 token 逐条创建领域事件、日志或 trace；仅在聚合窗口、工具/权限状态和 turn 终态形成可观测的状态变化。

### 6.5 断链与清理

Instance ACP session 断链（`relay_closed`）或实例回收时，`RelayEventHandler` 触发两类清理：宿主侧实例级回收（`terminateLocalDeadInstance` 注入，内部校验 nodeId，远程实例由机器级清理覆盖）与本节点实时资源删除（Chat Doc、Session Doc、广播订阅，先注销监听再销毁 Doc，杜绝僵尸监听器）。聚合器停止接收该 binding 的新事件并取消其 `rcsSessionId` 待 flush 批次；已排队或晚到的 ACP 帧均丢弃。

前端 WebSocket/relay 断开不触发聚合器取消批次或删除 Y.Doc；只要同一 Instance ACP session 仍存活，聚合器继续维护该 `rcsSessionId` 的实时镜像。新的 Instance ACP session 即使复用确定性 `rcsSessionId`，也只能创建新的空批次和当前实时投影，绝不得接续旧批次或旧 Y.Doc。

## 7. Action、Ack 与领域事件

### 7.1 Action envelope

```ts
interface ClientAction<TType extends string, TPayload> {
  commandId: string;                       // 幂等键，同会话唯一（服务端 epoch + 客户端 UUID，重试复用完整 ID）
  type: TType;
  sessionId: string;                       // send_prompt 必填：浏览器所见目标；服务端执行前校验确认绑定
  payload: TPayload;
  protocolVersion?: number;                // 服务端按会话绑定补充与校验（Q9，前端不感知）
  expectedProjectionVersion?: number;      // 服务端校验 VERSION_CONFLICT；前端乐观并发增强二期
  client?: { clientId: string; sentAt: string };  // 类型占位，服务端补充
}
```

服务端在已认证连接上发送 `yjs:command-epoch`；前端收到后才分配 `commandId = <epoch>.<UUID>`，同一未确认副作用意图跨断线和重连保持完整 ID。代次轮换仅影响新意图；客户端不得给旧 ID 补新前缀。epoch 只承担遗忘后的防重放围栏，不替代认证、授权或 RCS 归属校验。普通 Action 不能回退到裸 UUID；该内部协议随前后端同版本部署，旧页面需刷新完成新握手。前端 Action 携带完整 `commandId` 与业务参数。`send_prompt.sessionId` 必须是用户提交时看到的 ACP 会话，执行前与当前已确认绑定严格比较：缺失、未确认或已切换均返回 `ACTION.VERSION_CONFLICT`，在用户消息、turn 与 relay 发送之前拒绝。外层队列必须保留原字段；入队时采样到的新 generation 不能替代客户端原目标。校验通过后，真正的 relay 路由字段仍由服务端确认绑定注入。`protocolVersion` / `client` 由服务端补充；`expectedProjectionVersion` 为可选前置条件。

浏览器在收到确定成功回执前保留原始文本、图片与附件引用。确定拒绝后展示保留消息，用户明确选择“发送到当前会话”才建立新意图；共享投影切换不会自动改投。已交接 socket 后断线、回执丢失或 `ACTION.OUTCOME_UNKNOWN` 均显示未知结果，保留原幂等键且不提供盲目重发按钮；核对会话后由用户处理。

前端命令连接的 `connected` 表示当前 socket 已打开且已收到有效命令代次；物理 open 至代次到达期间保持 `connecting`，禁止业务发送。Yjs state-vector 握手独立进行，命令就绪也不代表历史同步已完成。会话自动引导仅在命令就绪后恢复；load/resume 未成功写入 socket 不得标记已进入，自动创建只在获得本次创建回执后标记成功，在途请求须去重。load/resume 的缓存命令身份只在本次动作连接内复用，断线后以新完整 ID 协调新绑定，避免旧命令的 duplicate 回执代替实际恢复；是否需要 Agent RPC 仍由运行连续性与投影凭据判定，在途旧执行器仍须先退场。prompt/create 等副作用动作的未知身份跨连接保留，不自动改写 ID。断线重连须等待新 socket 的代次，旧连接迟到帧不能推进新连接状态。

```ts
interface ActionAck {
  type: "action_ack";
  commandId: string;
  status: "accepted" | "committed" | "duplicate";
  turnId?: string;
  committedProjectionVersion?: number;
}

interface ActionError {
  type: "action_error";
  commandId: string;
  code:
    | "UNAUTHENTICATED"
    | "FORBIDDEN"
    | "SESSION_NOT_FOUND"
    | "VERSION_CONFLICT"
    | "INVALID_STATE"
    | "RATE_LIMITED"
    | "AGENT_UNAVAILABLE"
    | "PAYLOAD_TOO_LARGE";
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
}
```

`accepted` 只表示进入有界处理队列，`committed` 才表示业务事实已持久化。客户端在超时后只能使用相同完整 `commandId` 重发，不得换 ID 猜测执行结果。

1. 活动准入与历史结果独立：活动表只保留排队、验证和仍在执行的命令，最多 256 个 RCS 频道、每频道 512 条，cancel 各额外预留 2 个槽位。执行器退场即归还活动额度，断线未知历史不占活动名额。
2. 已提交、已接纳后失败及退场未知结果保存在独立历史中，最多 16,384 条，每条从结算起保留最多 10 分钟，其他命令不续期。窗口内重发返回原结果或 `ACTION.OUTCOME_UNKNOWN`，不调用 Agent。容量压力可提前回收一批历史。
3. 结果到期主动回收时，将本代已接纳命令的 `(rcsSessionId, commandId)` 留在独立身份集合中；该集合最多 16,384 项，不按 TTL 删除，命中返回 `ACTION.OUTCOME_UNKNOWN`。普通到期不轮换 epoch，避免客户端已分配的新意图被无关流量误拒。历史容量达到上限或身份集合无法容纳下一项时，必须先轮换服务端随机 epoch，才能释放旧代证据；向已认证连接发布新代次，发送失败关闭该连接以重新握手。被回收 ID 的旧前缀永久不再被当前进程接受，进程重启也生成新代次。容量换代和重启边界仍可能拒绝旧代新意图，客户端不得通过改写 ID 自动重放。拒绝旧身份只证明不能安全重放，不证明外部执行已结束。
4. 精确去重查询、历史维护、代次核验和新占位在同一个同步段完成。旧代仍在执行的精确记录继续返回原接受状态或未知结果，最终结算不能覆盖其他记录。未接纳的验证失败可释放占位；已接纳失败保留结果墓碑。
5. 用户显式放弃保留草稿时结束该次意图，之后手动输入相同内容使用新完整 ID；未放弃的未知意图保持原 ID。新代次不触发自动重放。

**转发失败兜底**（`channel/action-forward.ts` `forwardYjsAction`）：Action 到达 SessionChannel 前抛错（含 relay 发送失败）时，回退为脱敏 `AGENT_UNAVAILABLE` 错误（`retryable: true`），诊断上下文只进服务端日志；`relayReady` 前缓冲的消息在连接就绪后重放（`list_sessions` 跳过——连接建立后由 status 触发）。

#### 7.1.1 Peri 待发送队列（steer）Action

仅在能力协商成功（`peri.userInputQueue`）且投影 `userInputQueue.enabled === true` 时可用；投影结构与读取侧兜底见 §5.3，终态归属见 §8.1。

| Action type | payload（前端） | 出站方法 | 服务端补充的权威字段 |
| ----------- | --------------- | -------- | -------------------- |
| `enqueue_user_input` | `inputId`、`content`、`originalDraft?` | `session/input/enqueue` | `sessionId`、`generation`、`commandId` |
| `dispatch_user_inputs` | `inputIds[]` | `session/input/dispatch` | 同上 |
| `takeback_user_input` | `inputId` | `session/input/takeback` | 同上 |

四条约束（`channel/user-input-queue-action.ts`）：

1. **权威字段只来自服务端**：`sessionId` 取连接绑定的 `acpSessionId`（未绑定即 `INVALID_STATE`，不存在"缺 sessionId 的请求"），`generation` 取投影，`commandId` 取 Action 信封；翻译时显式重组出站对象，payload 里的同名浏览器字段一律被覆盖。
2. **generation 不猜值**：投影缺失时先补拉一次 `session/input/snapshot`（读操作），拿不到即明确失败。猜错会让 peri 以 `-32602` 拒绝整条命令，用户白等一个往返。
3. **`commandId` 原样转交 peri**：peri 侧按它做端到端入队去重（重试复用同一 ID 时队列只有一条）；RCS 的 `commandId` 去重表（§7.1）照常生效，两者互相独立。
4. **本路径不写 Chat Doc**：`user_input_delivered` 是 canonical transcript 的唯一写入信号（§5.2）。此处写入会让聊天区出现两条同样的用户气泡。

`content` 形状与 ACP prompt 不同：peri 侧是内部 `MessageContent`——纯文本折叠为裸字符串，图片为 `{type:'image',source:{type:'base64',media_type,data}}`，而 ACP prompt 是 `{type:'image',mimeType,data}`。双向转换集中在 `protocol/translator.ts`（`toPeriMessageContent` / `fromPeriMessageContent`），漏转换会静默丢图。`originalDraft` 固定发送（空草稿补空串），因为 peri 侧 `deny_unknown_fields` 下缺字段不可预期。

错误收敛（`channel/user-input-queue-wire.ts`）：

| peri 响应 | 公开错误 | 附加动作 |
| --------- | -------- | -------- |
| `data.rejected === true` 且快照代号 ≠ 本地投影代号 | `VERSION_CONFLICT` | 用响应携带的权威 `snapshot` 校正投影；否则前端继续用过期代号重试，表现为"点了没反应" |
| `data.rejected === true` 且代号相同（容量满 / 身份冲突 / 会话关闭） | `RATE_LIMITED` | 同样写回快照；**不是换代**，不得引导用户用旧代号重试 |
| 其余（含 `-32601`、只读 observer 的 `-32602`） | `INVALID_STATE` | 不重试 |
| 超时 / relay 断连 | `AGENT_UNAVAILABLE` | `retryable`，允许重发（同一 `commandId`） |

peri 四类队列侧失败共用同一个 `-32602` + `data.rejected` + `data.snapshot` 形状，因此"是否换代"必须由快照与投影的代号比对**证明**，不能见到标记就断言过期（本地无代号时按无法证伪处理，即按换代）。诊断只记录低基数字段（`kind`、`code`、`stale`），上游 `message` 与载荷不进日志。

**取回的成功即成功判定**：peri 的 `takeback` 对已不在 `queued` 的项（已 dispatching/claimed/delivered）不报错——回执成功但 `takenBack` 缺省。缺省即判定本次取回未生效（`INVALID_STATE`），否则前端会把草稿交回输入框，而该项同时仍在投递中，同一条内容出现两份。

**补拉与失效**：能力协商成功且 ACP 会话绑定后补拉一次快照（同一 ACP 会话只拉一次，`status` 重复 resend 不重复请求；换会话按新 `sessionId` 重拉——队列不跨会话）。补拉成功写 `enabled=true`，失败保持 `enabled=false` 且不影响会话可用性。relay 断连（`payload.connected === false`）时清补拉标记并同时 `resetUserInputQueue` + `enabled=false`：peri 队列不跨进程持久，断连后旧待发送项是幽灵数据，前端回退直发 `send_prompt`。

### 7.2 领域事件 envelope

> **评审决策（Q5）：事件日志体系不实现**。`eventId` / `eventSeq` 不显式建模、无事件日志持久化；`leaseEpoch` 为类型占位（运行时恒为固定值）。理由：YJS 底层 CRDT 已保证文档并发写收敛与顺序；单实例部署下进程内天然单写；"防重复副作用"由 `commandId` 去重表承担。以下类型与事件族仅作为协议形态参考，不作为实现契约。

```ts
interface SessionEvent<TType extends string, TPayload> {
  eventId: string;
  eventSeq: number;
  sessionId: string;
  organizationId: string;
  type: TType;
  occurredAt: string;
  commandId: string | null;
  turnId: string | null;
  leaseEpoch: number;
  payload: TPayload;
  schemaVersion: number;
}
```

推荐事件族：

- 会话：`SessionCreated`、`SessionBound`、`SessionDegraded`、`SessionClosed`。
- Turn：`TurnStarted`、`CancellationRequested`、`TurnCompleted`、`TurnCancelled`、`TurnFailed`、`TurnInterrupted`。
- 消息：`UserMessageAccepted`、`AgentEntryOpened`、`AgentContentAppended`、`AgentEntryCompleted`。
- 工具：`ToolCallStarted`、`ToolCallUpdated`、`PermissionRequested`、`PermissionResolved`、`ToolCallCompleted`。
- 生命周期：`AgentInstanceAttached`、`AgentInstanceDetached`、`AcpSessionRecovered`。

事件日志保存可恢复的稳定语义，不要求永久保存每个 token。（当前不实现；turn 终态、工具/权限状态等稳定语义直接由 Y.Doc 投影与 `commandId` 去重承担。）

## 8. 状态机与并发规则

### 8.1 Turn 状态机

```mermaid
stateDiagram-v2
    [*] --> accepting
    accepting --> running: 用户消息已提交
    accepting --> failed: 校验或提交失败
    running --> awaiting_permission: Agent 请求授权
    awaiting_permission --> running: allow
    awaiting_permission --> cancelled: deny / expiry
    running --> cancelling: 用户取消
    awaiting_permission --> cancelling: 用户取消
    cancelling --> cancelled: Agent 确认
    cancelling --> interrupted: 取消超时 / 连接丢失
    running --> completed: 正常结束
    running --> failed: Agent 或系统错误
    running --> interrupted: 实例失联 / 取消超时
    completed --> [*]
    failed --> [*]
    cancelled --> [*]
    interrupted --> [*]
```

终态不可逆。恢复执行必须创建显式的新 turn（事件日志体系未实现，不依赖 reconciliation 事件），不能把已终止 turn 改回 `running`。状态机权威实现位于 `state/aggregator.ts`（`applyNormalizedEvent` 守卫）与 `channel/session-channel.ts`（取消超时 → `interrupted` 兜底）；Session Doc 的 `session.activeTurnId` / `activeTurnStatus` / `activeTurnUpdatedAt` 平铺键为权威（见 §5.3），前端由 `turnStatus` 派生展示状态。

**steer run 的终态来源（peri 特有，易踩）**：peri 的待发送队列（`session/input/*`，能力键 `peri.userInputQueue`）在投递后由 peri 内部驱动新一轮执行，**不经过 `session/prompt`**，因此没有 prompt 响应帧可作终态。该轮 turn 的终态只由 transport 通知 `peri/agent_event_done`（params 平铺 `{ sessionId, stopReason, requestId? }`，ACP v1 没有 `turn_done` 的 SessionUpdate tag）携带 `requestId` 到达，`requestId` 与 `user_input_run_started` 的 `request_id` 同源。

由此产生两条硬约束：

1. acp-link 的 `isPeriTaskNotificationMethod` 白名单必须放行 `peri/agent_event_done`；丢弃它会让新 turn 永久停在 `loading`（无任何其他信号可收敛）。
2. 终态归属按 `requestId` 判定：`state/aggregator.ts` 的 `applyTurnTerminal` 只接受与投影 `userInputQueue.activeRequestId` 匹配的 `requestId`；steer run 进行期间，无 `requestId` 的终态（例如被打断的旧 prompt 响应在 relay 重连丢失 `pendingPromptTurns` 映射后的无 turnId 形态）一律拒绝，否则新 turn 会被提前终结、其后续增量全部被丢弃。

**已知边界（无真实 peri 二进制可验证，暂不加固）**：`user_input_run_started` 与随后补拉快照都未落到投影时（`activeRequestId` 为空），携带 `requestId` 的 steer 终态会因无法证明归属而被拒，该 turn 停在 `loading`，需要用户取消（cancel 超时兜底 → `interrupted`）才收敛。快照补拉（含权威 `activeRequestId`）是正常恢复路径；在拿到真机证据前不引入更宽的匹配规则，以免重新打开"旧 turn 终态终结新 turn"的口子。

### 8.2 并发控制

1. 同一 `rcsSessionId` 的命令按有界队列严格串行执行（`channel/command-coordinator.ts`，队列上限默认 64，超出返回 `RATE_LIMITED`）；`eventSeq` 事件日志未实现（Q5），串行性由进程内队列保证。
2. 默认每个会话仅允许一个活动 turn；若未来支持并行 turn，必须先引入独立 branch/thread 聚合，不能直接放宽约束。
3. 租约不实现（Q5 评审决策）：进程内单写由队列串行 + `commandId` 去重保证；`leaseEpoch` 类型占位，为多节点部署预留。
4. `commandId` 的历史结果在有界窗口内返回原 Ack；结果到期后保留精确身份，容量淘汰先轮换命令代次，旧完整 ID 不能因遗忘而重新执行。
5. Permission resolution 使用 compare-and-set：仅 `pending` 可迁移一次（`state/permission.ts` `applyPermissionResolution`），重复或过期回答返回幂等结果；迁移成功后才向 Agent 发 `permission.resolve`。
6. 标题更新、已读状态等非 Agent 操作可独立排队，但仍通过服务端领域命令写入；不能借 YJS client update 绕过授权。

## 9. 运行时权威性与断链

### 9.1 数据权威顺序

实时对话状态按以下顺序归属：

```text
Instance ACP session data（权威状态）
→ YJS Chat Doc / Session Doc（前端实时镜像）
→ ACPChannel / relay 消息（传递载体）
```

YJS 不保存可跨 Instance ACP session 恢复的旧投影，也不作为 Agent 状态的持久化真相。`rcsSessionId` 仅在对应 Instance ACP session 存活期间，为该前端 Agent 实例的实时资源提供隔离命名空间。

### 9.2 两类断链

| 断链对象 | YJS 处理 | 后续行为 | 实现位置 |
|---|---|---|---|
| 前端 WebSocket / relay 断开 | 不对 `rcsSessionId` 执行任何 YJS 状态清理 | Instance ACP session 存活时，客户端重连后同步当前实时 Y.Doc | `channel/gateway.ts` `handleClose` → `releaseRelay`（仅释放连接级资源与 relay 引用计数；Doc 保留） |
| Instance ACP session 断链或实例回收 | 删除该 `rcsSessionId` 的 Chat Doc、Session Doc、relay handle、广播订阅和热缓存 | 后续启动或连接的是新的 Instance ACP session，并创建新的 YJS 实时投影；不加载旧 Y.Doc | `channel/relay-event-handler.ts` `relay_closed` 分支（先注销广播监听再销毁 Doc，杜绝僵尸监听器） |

本地 `acp-link` 的 `createAcpServer` 以 server 实例持有 Agent 子进程、ACP 连接与活动会话。普通 relay WebSocket 关闭或 `disconnect` 只释放该连接的权限请求、提问与会话投递绑定；最后一条 relay 关闭也不终止 Agent。重连的 `connect` 复用存活的 ACP 连接并重新发送 status，刷新后继续对话由 prompt 的显式 `sessionId` 重新绑定通知路由，不执行重复的 `session/load` 回放。多个 relay 的 JSON-RPC 结果仅回发起 socket，Agent 通知按会话绑定投递；server 实例关闭才终止子进程，初始化与关闭竞态不得产生迟到的 ready 状态。

主服务在回复期间保留 relay，页面刷新不属于所有 relay 均断开的情况。所有 relay 因传输故障等原因均断开期间，Agent 仍可继续运行，但无活跃 relay 可接收其增量通知，旧 socket 上在途 RPC 的最终响应也会丢失。该边界不提供跨 relay 的内存队列或补发；客户端重连后同步现存 Y.Doc 投影并从后续交互继续，不能将断线期间未投递的增量当作已确认消息。

### 9.3 运行时更新

服务端将当前 Instance ACP session data 转换并单写入 Y.Doc，再通过 ACPChannel / relay 广播给同一 `rcsSessionId` 下的前端连接。前端不得直接写入业务内容。

当 YJS 更新或广播失败时，只影响当前实时链接；服务端必须保留 ACP session 的诊断上下文并返回可恢复错误，但不得把旧 Y.Doc 作为恢复输入。Instance ACP session 已断链时，任何晚到 ACP 消息均被丢弃。

## 10. 安全、隔离与隐私

- WebSocket upgrade 和每个 Action 均绑定认证会话；长连接期间权限撤销必须通过短期凭证、定期复验或主动踢除生效。
- 授权条件至少包含 `organizationId + userId + sessionId`，并校验 environment、Agent config、附件和工具资源属于同一租户边界。
- 浏览器输入、ACP 事件、工具参数与资源 URL 全部视为不可信；在进入领域事件前执行 schema、大小、编码和策略校验。
- 日志只记录关联 ID、状态、耗时和大小，不记录消息正文、工具参数、token、密钥或原始凭证。
- 错误分为内部诊断错误与 `PublicError`；Y.Doc 和 ActionError 只允许稳定、脱敏的公开信息。
- 对消息发送、连接、同步流量、工具调用和权限应答分别限流；租户、用户、会话和连接四级配额同时生效。
- 导出、删除和保留策略作用于业务会话记录、附件与缓存；删除任务应可审计且最终清除所有派生副本。

### 10.1 会话正文渲染端口

`ChatPanelHostPorts.renderTimeline` 只替换 CE 滚动容器里的正文。输入、权限/提问、提交与 Y.Doc 仍由 CE 管理；未配置端口不创建展示投影。宿主仅接收可见文本和逐字段白名单，不接收原始消息、内部工具结果或 OpenUI 程序。

- 配置了 `timelineAccessScope` 的面板在授权范围变化后，旧 Yjs 与新同步两条连接一并换代，不复用上个范围的会话副本、快照或回调；收到本次连接确认的双 Doc 基线才重新发布。切走保活面板和 renderer 故障同样收回旧动作。
- 同步正文使用服务端规范 `turnId:user` / `turnId:assistant` 身份；旧投影的同源纯错误段按确切的角色与源条目身份补齐已证回合，不按正文或邻近关系归属。窗口只在权威邻接证据成立时标记回合截断，无法辨认的历史终态保持未知。
- 文件入口只基于同回合的候选和 CE 预览 HEAD 明确授权证明签发；打开前重新检查，失败即退回并收回文件条目。正文更新不改变同一授权许可。

## 11. 背压、超时与资源治理

- 每连接维护有界发送队列。超过软阈值（64 KB）时合并 update 或跳过发送（客户端重连后经快照重新同步）；超过硬阈值时以可恢复错误关闭连接。（实现：`channel/broadcaster.ts` `sendToYjsWs` 的 `bufferedAmount > 64 KB` 跳过发送 + `Y.mergeUpdates` 合并；`YJS_MAX_CLIENTS` 默认 200 连接配额在 `channel/connection-registry.ts` 与 `channel/gateway.ts`。）
- ACP 读取循环与客户端广播解耦，单个浏览器永远不能阻塞 Agent stdout/WebSocket 消费。
- `send_message`、Agent 启动、首 token、turn 总时长、工具执行、权限等待和取消分别配置超时，避免用一个总超时掩盖阶段故障。（已实现：取消超时 10s → `interrupted`、权限请求超时默认 5min → `expired`，见 `channel/session-channel.ts`。）
- 命令准入在异步校验前预留预算：每 `rcsSessionId` 最多 64 条等待项及 1 条执行项，payload 合计 4 MiB，单条 Action payload 为 1 MiB（按 UTF-8 计数）。取消额外保留 2 条、2 KiB，并优先于普通等待项执行；这些容量不能替代 WebSocket 入口的积压预算。
- 未就绪连接的文本 pending 最多 64 条、1 MiB；取消额外保留 2 条、2 KiB 并优先重放。超限以 1013 关闭该连接；消费、关闭与转为 active 时同步维护字节账。二进制握手 pending 独立限制为 8 条、64 KiB；连接总量仍由 `YJS_MAX_CLIENTS` 限制。
- 最后一个客户端断开会 abort 旧队列、拒绝未执行项并取消回执等待；重连队列等待旧执行器退场，旧 finally 不得删除新队列。仍在执行的记录不因断线或时间逐出；已退场历史与活动准入分开，按 §7.1 的数量、期限与 epoch 围栏回收。去重检查先于版本前置条件，重放只得到原结果或明确拒绝，不得重新触发旧命令。该能力不提供外部执行终态或跨控制面结果恢复。
- **回放窗口**：`load_session` / `resume_session` 转发时开启，承接先于 JSON-RPC result 到达的历史回放流（见 §4.2）；当前会话更新或成功回执后静默 200ms 即结束，首帧前最长等待为 10s。旧会话更新与保活帧不续期，结束或 relay 释放时取消计时；窗口外或 Chat Doc 已有内容时保持聚合层拒绝语义。
- **keep_alive 心跳**（`channel/gateway.ts`）：服务端周期性下发 `keep_alive`，客户端超时未回（页面隐藏等）以 4501 关闭，不在后台自动重连；连接建立失败以 4500 / 4502 / 1011 终态或可重连码关闭（见 §4.1）。
- Agent 实例按租户与用户并发配额治理；空闲回收必须确保无活动 turn、无待处理权限和无未提交事件（实例级活跃由 `touchInstanceActivity` 观测，见 20 号文档 §7）。
- 服务关闭时停止接收新 Action，完成或中断在途提交，释放 relay 引用与实例引用，然后关闭连接。

## 12. 可观测性与 SLO

### 12.1 关键指标

- 连接：在线连接数、认证失败、重连率、心跳超时、背压断连。
- 同步：初始同步耗时、当前 Doc 大小、update 大小/频率、连接重同步耗时。
- 交互：Action Ack 延迟、消息提交延迟、首 token 延迟、turn 完成时长、取消延迟。
- Agent：启动成功率、ACP 断连、实例复用率、空闲回收、僵尸实例。
- 一致性：命令去重命中、晚到 ACP 消息丢弃、YJS 镜像失败、Instance ACP session 断链数量。
- 资源：每会话 Doc 内存、广播队列深度、事件批次大小、Redis/Durable Store 延迟。

### 12.2 Trace 与日志关联

统一携带 `traceId`、`organizationId`（可哈希）、`sessionId`、`rcsSessionId`、`turnId`、`commandId`、`instanceId`、`acpSessionId` 和 `connectionId`。从浏览器 Action 到 Agent command、ACP session data 更新及 YJS 广播形成一条 trace，但正文和敏感参数不进入 span attribute。

建议 SLO：

- 已热启动会话的 Action committed Ack：P95 < 300 ms（不含 Agent 响应）。
- Agent 首个可见增量：在 Agent 产生后 P95 < 200 ms 到达健康客户端。
- 断线重连后状态恢复：P95 < 2 s（常规 Doc 大小范围内）。
- 已提交消息丢失率：0；重复业务效果率：0。

## 13. 失败矩阵

| 故障 | 用户可见行为 | 系统动作 | 数据保证 |
|---|---|---|---|
| 浏览器短暂断线 | 显示离线/重连 | 仅释放连接级资源；Instance ACP session 存活时重新同步当前 Y.Doc | 不影响实例内实时状态 |
| 服务节点崩溃 | 短暂重连或实例断开 | 能重新连接仍存活的 Instance ACP session 时同步其当前 Y.Doc；否则清理 YJS 实时状态 | 不伪造完成 |
| Redis 不可用 | 跨节点实时广播受限 | 降级或关闭受影响连接；不得以 Redis 恢复旧 Y.Doc | ACP session data 不被缓存替代 |
| Durable Store 不可用 | 不影响已运行实例的实时流 | 不把业务持久化故障伪装成 YJS 恢复；按业务存储策略处理 | YJS 不承担持久化真相 |
| Agent 启动失败 | 连接以终态码关闭（4500 机器离线 / 4502 配置性失败），前端展示对应 UI | 不创建 YJS 实时投影，记录脱敏原因；客户端停止或按退避策略重连（§4.1） | 不产生幽灵实例 |
| ACP 中途断开 | 当前交互中断 | 删除该 `rcsSessionId` 的 YJS 实时资源，丢弃晚到 ACP 消息 | 不伪造完成 |
| 慢消费者 | 短暂落后后重新同步当前 Doc | 合并更新或断开重连 | 不影响 Agent 与其他用户 |
| 客户端重复 Action | 返回原结果 | `commandId` 去重 | 副作用一次 |
| Y.Doc 镜像损坏 | 当前连接 `degraded` 或断开 | 从仍存活的 Instance ACP session data 重新生成当前实时 Doc；若实例已断链则删除 Doc | 不使用旧 Y.Doc 作为恢复源 |

## 14. 典型用户场景验收

### 隔离维度速览

| 隔离维度 | 主区分键 | 强制机制 |
|---|---|---|
| 组织 | `organizationId` | 认证上下文中的组织授权，以及存储、缓存和广播键的组织命名空间 |
| 智能体配置与运行环境 | 持久化的 `environmentId + agentConfigId` | 服务端从会话绑定解析可信配置，忽略客户端覆盖字段 |
| 前端 Agent 实例 | `rcsSessionId` | 以 `rcsSessionId` 唯一命名 Chat Doc、Session Doc、relay handle、缓存与广播通道；一个 ID 对应一份前端 Agent 实例状态 |
| Agent 运行实例 | `instanceId` | 仅用于服务端选择命令投递目标与管理实例生命周期，不承担隔离职责 |
| ACP 会话投递 | `acpSessionId` | 仅用于 ACPChannel/relay 将协议消息投递至既有的 `rcsSessionId` 上下文，不承担隔离职责 |
| 同前端 Agent 实例的连接 | `connectionId` | 独立心跳、awareness、背压队列和连接级限流；共享同一 `rcsSessionId` 的服务端权威投影 |

### 场景 A：首次进入会话

用户打开 ChatPanel 后先看到 loading；认证、授权、`ensureRunning`（连接建立时执行，复用或创建实例）和两份 Doc 快照同步完成后进入 ready。Agent 尚未启动不影响浏览历史；`ensureRunning` 只在连接建立时执行一次，后续 Action 不再创建实例。建立失败时按关闭码展示对应状态（4500 机器离线手动重试 / 4502 配置失败 / 其他可重试），不清空已有消息。

### 场景 B：发送消息并收到流式回复

用户消息在服务端提交后只出现一次；Agent 文本稳定增量更新同一个 `Y.Text`；工具调用和权限请求作为结构化内容呈现；完成后 turn 和 entry 同时进入终态。刷新页面得到相同顺序和内容。

### 场景 C：刷新与多标签页

刷新或新标签页使用相同 `rcsSessionId` 恢复同一份前端 Agent 实例状态与 Doc。用户消息不由前端乐观写入共享 Doc，因此不会与后端回显双写。两个标签页都能看到更新，但 awareness 和发送队列互不影响。

### 场景 D：生成期间服务切换节点

连接中断后客户端自动重连，并重新连接仍存活的 Instance ACP session；服务端据当前 ACP session data 同步实时 Y.Doc。若无法重新连接该 Instance ACP session，则当前 YJS 实时状态被清理，turn 明确标记为 `interrupted`，不会自动重发用户 prompt。

### 场景 E：权限请求

Agent 产生结构化 `PermissionRequested`；有权限的用户只能解决一次。允许后继续原 turn，拒绝或超时后进入清晰终态。权限原始策略与敏感工具参数不进入公开 Doc。

### 场景 F：组织隔离——同一资源 ID 不可跨组织访问

组织 A 与组织 B 分别拥有会话、Environment、Agent config 和 Agent 实例。**区分依据是认证上下文的 `organizationId`；服务端以它作为资源查询条件和存储/缓存/广播命名空间，绝不只凭资源 ID 定位。**组织 B 的用户即使通过地址栏、WebSocket Action、重放历史报文或缓存内容提交组织 A 的 `sessionId`、`environmentId`、`agentConfigId` 或 `instanceId`，服务端仍必须先以当前认证主体的组织上下文解析资源，再决定是否继续处理。

### 场景 G：智能体隔离——不同 Agent config 与 Environment 的会话互不串流

同一组织中，用户同时使用智能体 A 和智能体 B；两者可以配置不同的 `agentConfigId`、Environment、Machine、workspace、模型、工具和 Permission 策略。**区分依据是会话创建时持久化的 `environmentId + agentConfigId` 绑定；每次动作均由服务端按该绑定解析运行环境，而非接受浏览器提供的配置。**浏览器只提交会话和动作意图，不能在后续请求中改写绑定。

### 场景 H：同一智能体的多个前端实例隔离

同一 `agentConfigId` 可因不同用户、不同持久化会话、不同 Environment、并发打开或故障恢复而对应多个前端 Agent 实例。**区分依据唯一是 `rcsSessionId`：每个 `rcsSessionId` 对应一份前端 Agent 实例状态，并独立命名 Chat Doc、Session Doc、relay handle、缓存和广播频道。**`instanceId` 只用于服务端选择命令投递目标，`acpSessionId` 只用于该链路内的协议消息投递；两者均不能决定数据归属或隔离边界。

### 场景 I：同一智能体、同一实例的会话投递

在实例复用策略允许时，一个 Agent 运行实例可承载多个前端 Agent 实例。**每个前端 Agent 实例仍仅以 `rcsSessionId` 区分，并独立绑定两份 Y.Doc、缓存和广播通道。**同一 relay/Channel 内的 `acpSessionId` 仅用于将 ACP 协议消息投递回已绑定的 `rcsSessionId`，不承担隔离职责。

前端在该 Channel 为 `loading` 时禁止切换会话，因此单条交互信道不支持多个会话并发切换或同时生成；会话切换只发生在非 loading 状态。该限制避免了同一信道中 ACP 消息在活跃会话之间竞争路由，实例级连接和进程资源仍可复用。

### 场景 J：同一会话的多标签页与多节点隔离

同一用户在两个标签页打开同一前端 Agent 实例，或连接因负载均衡落在不同服务节点时，应共享已确认的会话投影，但不共享连接级状态。**会话数据以同一 `rcsSessionId` 归并，连接状态则以 `connectionId` 独立管理。**该场景验证“共享前端 Agent 实例”与“隔离连接”的边界。

### 场景 K：并发受限时建立 YJS 链接

用户进入 ChatPanel 时，服务端在 WS 建立流程中按可信的 `userId + agentId` 执行 `ensureRunning(ownerUserId, agentId, requestedInstanceUid?)`（宿主桥接 `packages/agent-runtime/src/server/services/chat-channel-bootstrap.ts` 装配）：已有可复用的运行实例则复用；只有需要创建新实例时才检查 Environment `maxSessions`、平台与用户实例并发上限（编排域配额，见 20 号文档 §8.2）。**并发配额约束的是 Agent 运行实例，不是 `rcsSessionId` 或既有 YJS 链接。**

实例可用后，前端再以 `rcsSessionId` 建立 YJS 链接；YJS 连接数另受 `YJS_MAX_CLIENTS` 限制。任一限制拒绝时，服务端返回明确错误并关闭或拒绝本次链接（终态关闭码见 §4.1）；前端显示失败状态，不自动排队、轮询或无限重试，也不得影响已有 `rcsSessionId` 的连接和投影。

### 场景 L：实例回收后的 YJS 链接恢复

实例 ACP session 断链或实例被回收时，服务端关闭相关前端链接并删除该 `rcsSessionId` 的 Chat Doc、Session Doc、relay handle、广播订阅与热缓存；前端将该 `rcsSessionId` 标记为已断开。前端 WebSocket 断开本身只释放连接级资源，不触发上述 YJS 清理。

当用户重新进入时，服务端重新执行 `ensureRunning` 并为新的 Instance ACP session 创建新的 YJS 实时投影；如重新使用同一确定性 `rcsSessionId`，也只能创建空的当前投影，绝不得加载已删除的旧 Y.Doc。普通网络断线可在原实例仍存活时按既有退避策略重连；因实例回收关闭或页面隐藏导致 keepalive 超时的链接，不在后台自动重连，而是在 ChatPanel 从隐藏变为可见时触发一次连接尝试。Machine 不可用仍保留用户显式重试，避免无意义循环。

## 15. 设计决策摘要

1. **服务端单写 Y.Doc 业务内容**，以消除回显双写、越权修改和冲突语义不清。
2. **Action 与 YJS Update 分离**，用命令表达意图，用投影表达已确认事实。
3. **事件日志不实现（Q5 评审决策）**：YJS CRDT 已保证文档并发写收敛与顺序，单实例进程内天然单写；防重复副作用由 `commandId` 去重表承担；快照持久化（Redis CAS）承担会话切换前的并发安全清理，不是恢复旧 Y.Doc 的来源。
4. **单会话租约不实现（Q5 评审决策）**：进程内单写由 CommandCoordinator 队列串行保证；`leaseEpoch` 类型占位，为多节点部署预留，不做进程外租约。
5. **Chat Doc / Session Doc 分离**控制高低频状态耦合，并以统一 `projectionVersion` 关联。
6. **单活动 turn**作为当前领域不变量；并行对话未来通过 branch/thread 模型显式引入。
7. **至少一次传输 + 幂等命令**替代对网络“恰好一次”的不现实假设。
8. **不可证明的恢复不自动重放 prompt**，优先避免重复外部副作用。
9. **共享 relay 引用计数**：同一 `instanceId + userId` 的多标签页共享 relay handle 与入站监听，引用计数归零才释放——实例连接级资源有界，会话切换不重建 relay。
10. **回放窗口承接历史回放流**：load/resume 转发时先开启最长 10s 窗口，让早于 JSON-RPC result 的历史增量可投影；当前会话更新或成功回执后静默 200ms 收口，显式完成可立即收口。窗口外保持聚合层拒绝语义，不伪造会话连续。
11. **实例生命周期归编排域**：Chat 域经 `ensureRunning` / `connectAgentRelay` 消费实例，创建与销毁由编排域契约负责（见 20 号文档），Chat 域不直接触碰 spawn/stop。
12. **待发送队列（steer）的真相在 peri**：RCS 只做校验、翻译、转发与投影，不缓存队列状态；`generation` / `commandId` / `sessionId` 一律服务端权威注入，投递信号 `user_input_delivered` 是 canonical transcript 的唯一写入源（§7.1.1、§8.1）。

以上约束共同定义当前实现形态：YJS 提供低延迟、多端一致的交互投影；`commandId` 去重与 Turn 状态机提供恰好一次与终态收敛；ACPChannel 隔离 Agent 协议；各层都能独立演进，而不破坏会话事实的一致性。
