# Peri 4.6.5 / 5.6.1 接入与升级

## 兼容边界

AOS 继续使用 ACP v1，不开启实验性的 `PERI_ACP_V2_PREVIEW`。沙盒镜像安装版本为 `agent-v5.6.1`，同一套接入代码也支持 `agent-v4.6.5`。

| 差异 | AOS 的处理与影响 |
| --- | --- |
| 5.6.1 的 ACP v1 只允许一个 attachment | 在物理连接内协调会话切换，等待当前执行结束后 close，再 new/load/resume；两个版本都声明 close，因此都采用同一规则 |
| 多个调用共用一个持久 Instance | 完整 prompt 串行；交错请求自动无回放 resume 自己的会话，保留工作目录；同一实例的并发延迟会增加，不同实例仍可并行 |
| steer 不经过 session/prompt | 从已协商的队列快照、run_started、匹配 requestId 的 done 跟踪实际运行；控制回执不当作执行终态 |
| 主回复结束后仍有后台任务 | 根据 live bg-task 快照和增量识别后台活动；跨会话切换明确返回 busy，保留原会话继续控制，任务结束后可重试，避免取消任务或把父会话置为 closing |
| 排队取消、断线与重连 | 排队 prompt 本地返回 cancelled，不调用 SDK cancel 或清理其他任务权限；队首和拆除前重查连接、客户端，旧请求不转移到新进程 |
| detached 会话上的控制操作 | 模型、模式和输入队列操作按需恢复目标会话；活动会话的插话直接送达，切换等待在途控制收口 |
| 内置 MCP 合并，动态工具改名 | AOS 使用通用工具事件与标准 MCP 配置，无旧工具名硬编码；外部 MCP 的发现和调用实测通过 |
| 自动会话标题 | 继续消费现有 session_info_update；新版标题生成可能增加一次模型调用 |
| LANGFUSE_METADATA | 统一注入 JSON 字符串；5.6.1 实测发送 agent_config_id，4.6.5 忽略该新变量，原有 user ID 上报正常 |

因此本次升级不能称为“对 AOS 零影响”：主要影响是同一实例的并发吞吐、切换等待时间、后台任务期间切换需重试和新版额外标题模型调用。新变量在旧版中安全透传，但不会让旧版获得其尚未实现的 metadata 上报能力。

## 本地验证范围

使用官方发布的 macOS ARM64 二进制，并核对发布校验和；测试使用独立配置、工作目录与会话数据库，浏览器测试另隔离 HOME，不替换开发机全局 Peri。

1. 4.6.5 与 5.6.1，分别走本地 `createEnginePlugin` 与远端生产 `createPeriHandler` / `AcpDispatcher` 路径，使用真实 SDK、stdio、relay 和 Peri 进程。
2. 可控 HTTP 模型服务验证文本、文件读写、Skill 安装及执行、标准 HTTP MCP 发现与调用、权限允许/拒绝、取消后继续、模型/模式切换、新建/加载/恢复会话。模型服务和 MCP 服务为本地 fixture，Peri 与 AOS 接入路径真实运行。
3. 延迟流中交错新建会话，确认原 prompt 正常 end_turn；独立 steer 执行期间切换同样等待真实终态。
4. 使用 4.6.5 生成的真实会话数据库，停进程备份后交给 5.6.1 加载，继续执行上述流程。
5. 捕获真实 gzip OTLP HTTP 请求，确认 5.6.1 发出的 `langfuse.user.id` 与 `langfuse.trace.metadata.agent_config_id`；未使用生产 Langfuse 服务。
6. AOS 本地浏览器连接真实 DeepSeek 模型，验证聊天、文件工具、刷新恢复、新建与历史会话继续。
7. 在现有 ARM64 Linux 沙盒基础镜像内运行官方 5.6.1 Linux 二进制，确认可启动，并在隔离 HOME 下完成 Hindsight marketplace 添加和插件安装；同时构建沙盒使用的 acp-runtime bundle。这不是完整新镜像构建或 Hindsight 后端调用验证。

永久回归位于 `packages/plugin-peri/src/__tests__/session-close-*.test.ts` 和 `peri-session-activity.test.ts`，覆盖真实 SDK/stdio 切换、并发、取消、断线、失败回滚、控制操作和活动通知。

```bash
bun test packages/acp-link/src/__tests__/ packages/plugin-peri/ --isolate
bun run fastcheck
bun run precheck
bun run docs:build
```

未逐一验证所有第三方 MCP、模型提供商和 Hindsight 远端后端；标准协议路径通过不代表所有外部服务均完成验收。

## 发布与回滚

1. 发布需要同时更新 AOS / machine 接入代码和沙盒镜像，不能只替换旧 machine 内的 Peri 二进制。
2. 升级前停止 Peri，备份实际会话数据库、相关 WAL 和配置。已验证 4→5 读取迁移；未验证 5 写入后的数据库能被 4 直接读取。
3. 回滚沙盒版本到 `agent-v4.6.5` 时保留本次接入代码，并恢复升级前的会话数据备份；不要以只降级二进制代替数据回滚。
