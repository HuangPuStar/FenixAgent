# S3 中转大文件传输：首版设计

日期：2026-12-01。用户已选定 S3 中转，并确认传输失败可整文件重传；本文件细化待审阅的首版范围，不代表功能已经实现。

## 1. 首版范围

1. 支持 workspace 单文件上传、下载，单文件上限 **1GiB（1,073,741,824 字节）**。
2. **不超过 20MiB 沿用现有链路，超过 20MiB 走 S3 中转**，上传与单文件下载使用同一分流阈值。20MiB 按项目既有口径为 `20 * 1024 * 1024` 字节。这是客户端传输策略，原有接口的 92MiB 容量契约、预览和文本编辑不因此改变。
3. 大文件上传只支持新建；同名返回 409，提示改名重传。小文件已有的显式覆盖能力不变。
4. 多文件使用现有顺序批次：小文件按每批合计不超过 20MiB 处理，超过 20MiB 的单文件单独走 S3；目录上传保留相对路径。文件区、聊天普通附件和文件选择器共用上传客户端，并在该入口统一执行分批策略、同步调整容量校验；聊天图片的内联处理不扩容。
5. 首版不扩展大目录 ZIP 下载，不做断点续传、任务中心、后台队列、传输历史、持久上传会话或数据库变更。外部 `/api/v1` 本次保持原契约。

交付在主服务编排增加一个 RCS 自有、可供后续功能复用的 S3 兼容存储，再增加一组薄接口和两个文件搬运指令。

## 2. 架构与归属

```text
上传：浏览器 ──HTTP PUT──> S3 临时对象 ──HTTP GET──> 执行端安全落盘
下载：执行端安全读文件 ──HTTP PUT──> S3 临时对象 ──HTTP GET──> 浏览器

控制：浏览器 ──认证 JSON 请求──> Machine Facade ──既有 file_op──> acp-link
```

- 主服务负责环境授权、生成签名 URL、校验对象和编排；大文件正文不经过主服务 HTTP body 或 file-ws。
- Machine 包是文件传输 owner，沿用 `route → Facade → AgentFileService → BackEnd`。S3 调用封装在包内 adapter，使用 Bun 内置 `S3Client`，不引入第三方 SDK 或独立存储框架。
- `RemoteBackend` 复用 `sendFileOpAndWait` 下发搬运指令；`LocalBackend` 在本地执行相同搬运过程。配置了远程机器但断连时仍明确失败，不回退本地。
- 在 `@fenix/plugin-sdk/secure-workspace-upload` 现有安全文件能力中补充流式读入、暂存与提交接口，本地与 acp-link 共用。不得把大文件转换成整包 Buffer、Base64 或 Blob，也不得先调用受 92MiB 限制的快照读取接口。
- 不新增公共包、数据库表、Redis 状态或 JSON-RPC 协议栈。超时、取消、背压和事件仍归现有文件模块管理。

### OSS 对象组织

采用“同一 OSS 实例、按用途分桶、桶内按稳定 ID 分层”。首版只创建临时传输桶 `fenix-transfers`，后续长期业务文件按真实用途创建自己的桶，分别管理权限与保留时间，不预建空桶。

```text
OSS（main 编排中的 oss / RustFS）
└── fenix-transfers                         # 私有临时桶，1 天过期
    └── workspace/
        └── {organizationId}/
            └── {userId}/
                └── {environmentId}/
                    ├── uploads/{uploadId}     # 浏览器上传，执行端下载
                    └── downloads/{downloadId} # 执行端上传，浏览器下载
```

约定：

1. 一个传输 ID 对应一个完整文件对象，使用随机 UUID；首版不产生分片对象、索引文件或旁路数据库记录。
2. 组织、用户、环境 ID 均由认证与授权后的上下文取得，方向由服务端接口决定；浏览器不能传 bucket、key 或跨主体前缀。
3. 原文件名与 workspace 目标路径随上传完成请求、下载结果传递；对象名不携带原文件名或本地路径。下载文件名通过 Content-Disposition 设置，同名文件因 UUID 不同而互不覆盖。
4. key 是对象的组织方式，不是授权依据；每次签发 URL 和完成导入都要检查当前环境访问权。
5. `fenix-transfers` 仅保存临时传输副本，整个桶配置 1 天过期。workspace 中已落盘的文件仍是业务文件，删除临时对象不影响它们；未来的长期文件不进入此桶。
6. 新业务复用 OSS 的连接配置，维护自己的桶、key 生成与授权规则。首版不抽象通用文件管理服务，不为后续业务提前实现目录或接口。

## 3. 仅新增 3 个 Web 接口

前缀：`/web/environments/:environmentId`。均走现有认证守卫和 Machine Facade，每次重新校验当前组织与 Environment 属主；响应沿用 `{ success, data }` / 文件域错误信封，并补齐 OpenAPI schema。

| 方法与路径 | 请求 | 成功返回的 data |
| --- | --- | --- |
| `POST /file-uploads` | `{ size }` | `{ uploadId, uploadUrl, expiresAt }` |
| `POST /file-uploads/:uploadId/complete` | `{ path, size }` | `{ files: [{ name, path, size, version }] }` |
| `POST /file-downloads` | `{ path }` | `{ downloadUrl, fileName, size, expiresAt }` |

约束：

- `path` 是完整 workspace 相对文件路径，例如 `user/datasets/sample.zip`。不得接受本机绝对路径、浏览器 cwd、S3 key、bucket 或外部 URL；复用既有路径与软链接防护。
- `size` 必须是大于 20MiB 且不超过 1GiB 的整数；`uploadId` 必须为 UUID。服务端始终复核对象和文件的真实大小。
- `uploadId` 由主服务生成，但不保存上传会话。对象 key 由可信上下文拼成 `workspace/{organizationId}/{userId}/{environmentId}/uploads/{uploadId}`；下载使用同前缀下的 `downloads/{downloadId}`。
- 完成上传时重新验证目标路径；初始化不绑定目标路径，避免额外的签名票据或会话状态。浏览器不能指定其他用户的对象 key，也不能直接传一个 URL 让机器抓取。
- 初始化先检查 S3 配置及执行端能力，避免用户上传后才发现机器不支持。上传初始化和完成请求可到达不同主服务进程；远程执行仍沿用现有 file-ws 连接归属，不引入新的跨进程调度机制。

### 上传流程

1. 现有 `uploadFiles()` 识别大文件，调用初始化接口取得 UUID 和短期 PUT URL。
2. 浏览器使用 XHR 直接 `PUT File` 到 S3，通过 `xhr.upload.onprogress` 的 `loaded / total` 显示 0–100% 上传进度；不使用 multipart，也不携带主服务 cookie、API Key 或组织 header。
3. 浏览器发送字节达到 100% 后，沿用现有 `saving` 状态显示“正在保存文件”。必须等 S3 PUT 返回成功才调用 complete；100% 只表示浏览器上传结束，不能据此显示整体成功。主服务根据当前认证上下文重建 key，通过 HEAD 核对真实长度与 `size` 一致且不超过上限，再生成 GET URL。
4. Facade 打开同一环境的文件执行面，发送 `import_file`；本地环境执行等价操作。GET 携带 HEAD 对应的 `If-Match`，避免检查后对象被替换而导入另一份内容。
5. 执行端逐段计数并计算 SHA-256。Linux 优先写入无目录名的 `O_TMPFILE` inode，再从该描述符原子无覆盖发布；其他支持的 POSIX 环境使用 workspace 外、同文件系统、权限 0700 且归当前服务身份所有的私有暂存目录，再经受控目录句柄发布。同名冲突不得覆盖；暂存内容不能通过 workspace 路径被替换或预览。
6. 提交成功后返回现有上传 DTO，并通过既有机制发出一次 `upload` 文件事件。浏览器此时才显示成功并刷新文件树。

### 下载流程

1. 文件区根据树中大小选择大文件下载；大小未知时先查询既有 stat。客户端元数据只用于分流，服务端仍校验真实文件大小与类型。
2. 浏览器调用 `POST /file-downloads`。主服务生成私有下载对象 key 和 PUT URL，发送 `export_file`。
3. 执行端安全打开一次源文件描述符，确认是普通文件并检查上限，使用有界流 PUT 到 S3，携带确定的 Content-Length。读取前后核对文件元数据，可检测的内容变化使本次导出失败。
4. 主服务复核 S3 对象大小与执行结果一致，返回短期 GET URL，并签入现有文件名编码规则生成的 `Content-Disposition: attachment`。
5. 浏览器触发原生下载，不使用 `fetch(...).blob()`。界面只承诺“已开始下载”，实际传输进度、完成或失败由浏览器下载管理器展示。

## 4. file-ws 与安全文件工具的最小改动

注册能力增加 `s3Transfer: true`；未声明该能力的旧 acp-link，大文件操作返回明确的升级提示，旧文件操作继续可用。

| operation | 关键 params | 结果 |
| --- | --- | --- |
| `import_file` | `environmentId, path, downloadUrl, expectedSize, expectedEtag` | `name, path, size, version` |
| `export_file` | `environmentId, path, uploadUrl, maxBytes` | `name, size` |

1. 指令、结果仍使用既有 `file_op` / `file_op_result`；机器无 S3 长期凭据，只接收指定对象、指定方法的签名 URL。主服务构造 URL；执行端禁止跟随 HTTP 重定向，避免意外转发签名或访问其他地址。
2. 两个操作加入现有“不自动重试”集合，以及超时、请求取消、连接关闭、连接替换时的 `file_op_cancel` 清理集合。机器端沿用 `activeFileOps` 与 AbortController，断连时中止相关流。
3. 每个执行端同时最多搬运 1 个大文件，超额返回既有 `429 busy`；首版不排队。前端沿用文件区在途锁，顺序执行已有批次。
4. 导入使用 `uploadId` 派生 `op_id`，流式计算 version 后复用既有上传锁与 10 分钟结果回执。重复 complete 在回执有效期间返回原结果，不重复创建或发事件。
5. 回执仅在执行端进程内有效。进程重启或回执过期后，已存在的目标返回 409；提示用户刷新确认，不覆盖、不声称具备持久幂等保证。
6. 导入失败或取消时释放暂存与句柄；Linux 无名 inode 在进程异常退出后由内核回收。具名 fallback 暂存只存在于 workspace 外的 `.fenix-transfer-staging`，由共享大文件导入实现内部扫描该服务私有目录，清理超过 24 小时的系统 `.part` 文件；工作区注册不触发清理，不扫描或按名称删除用户工作区文件。底层文件系统不支持无名 inode 时，私有暂存与目标必须同盘，无法安全原子发布则明确失败。

## 5. 部署与固定参数

按用户指定，OSS **直接定义在 `docker/main/docker-compose.yml`，作为 RCS 的必需基础依赖**。服务名为 `oss`，使用仓库已有的 RustFS 实现，实例归 RCS 所有，供 RCS 的当前与后续功能共用；RAGFlow、workflow 现有私有实例保持各自归属。

启动关系：`oss 健康 → oss-init 成功 → rcs 启动`。

1. `oss` 接入主服务的 `fenix-server` 网络，数据 bind 到 `docker/main/oss-data`（Compose 中为 `./oss-data:/data`），固定镜像 tag。
2. `oss-init` 是同一编排中的一次性幂等初始化服务，复用仓库已有初始化方式，负责等待健康、创建私有传输桶、设置 CORS 与生命周期；重复部署不清空桶或用户对象。
3. `rcs.depends_on` 保留 PostgreSQL 依赖，增加 OSS 健康与初始化成功条件。OSS 不设置独立 feature profile，也不再新增单独的传输服务 Compose。
4. 仓库根开发 Compose 同步提供同名服务与依赖，数据落自己的 `./oss-data`，保证开发/生产结构一致；真实数据仍按两套编排隔离。
5. 初始化与健康检查使用容器内地址 `http://oss:9000`；应用生成签名 URL 使用浏览器、主服务与机器均可访问的 HTTP/HTTPS origin，签名后不改 hostname。管理控制台仅按既有运维方式提供受限入口。

现有部署文档中“主服务只内联 postgres/redis”的规则，实施时按本次用户决定同步更新；不把其他组件的私有对象存储并入主服务实例。

| 配置 | 首版值或规则 |
| --- | --- |
| S3 地址 | 一个 HTTP/HTTPS origin，浏览器、主服务和所有机器都可访问；不带用户信息、path、query 或 fragment，签名后不能替换 hostname |
| 桶 | 首版只创建 `fenix-transfers`，关闭版本控制与对象锁，只存临时对象；后续按用途增加业务桶 |
| URL 有效期 | 每次签发 15 分钟；不是一次性链接，也不即时撤销已签发 URL |
| 每段传输总时限 | 10 分钟；失败后由用户重新发起，不后台续传 |
| 搬运控制请求 | 前端 11 分钟；仅相关请求关闭 Bun 的空闲超时，业务层仍以 10 分钟 AbortSignal 截止 |
| 反向代理 | 搬运控制请求读超时至少 11 分钟；S3 入口单请求正文上限 1GiB，使用流式转发 |
| S3 CORS | 仅允许控制台实际 origin、PUT 和必要的 Content-Type，正确响应 OPTIONS 预检；不使用 credential 模式 |
| 清理 | 仅对 `fenix-transfers` 全桶配置 1 天对象过期，交给 S3 生命周期异步回收；不承诺恰好 24 小时删除 |

URL 在每个阶段开始时重新签发，因此浏览器上传与机器下载分别拥有自己的时限。大文件下载链接过期后重新准备；首版接受再次导出。

OSS 连接是 RCS 的共享部署配置，声明在宿主 `apps/server/src/env.ts`，通过现有装配投影注入 Machine 配置。首版继续由 Machine adapter 使用 Bun S3Client，不另建通用存储模块：

- `RCS_S3_ENDPOINT`：各端均可达的 HTTP/HTTPS origin，支持内网域名、IP 和端口。
- `RCS_S3_ACCESS_KEY_ID`：应用接入账号。
- `RCS_S3_SECRET_ACCESS_KEY`：应用接入密钥。
- `RCS_S3_REGION`：默认 `us-east-1`。

传输桶名仍归 Machine `envDefinitions`：`RCS_FILE_TRANSFER_S3_BUCKET`，默认 `fenix-transfers`。宿主与模块不得重复声明同名键，环境模板从声明重新生成，不手改生成物。

main 编排始终启动 OSS 并注入完整应用配置；脱离 Compose 的源码运行允许不配置 OSS，此时保留原有小文件能力，大文件返回明确配置提示。endpoint 和账号密钥部分配置时启动校验失败。接入账号授予 RCS 实际使用业务桶所需的权限；仅初始化服务使用建桶、配置策略等管理权限，不向浏览器或机器分发长期密钥。

**容量限制有两道真实边界：**Bun 的基础 presign 接口没有内容长度约束选项，不能把浏览器声明的 size 当作 S3 写入上限。自建 RustFS 的所有数据访问统一经过上述限流、限正文大小的入口；主服务 HEAD 和执行端实际字节计数再次校验。将来直接接云 OSS 时，须另外配置等价的入口大小约束，不能宣称此基础 PUT URL 自带 1GiB 限制。

主服务原有 108MiB HTTP body 限制与 128MiB WS 消息预算不变；大文件不经过这些正文通道。签名 URL、密钥和带签名的 query 不进入日志或错误响应；传输结果与错误响应使用 `Cache-Control: no-store`。

## 6. 失败、观测与用户反馈

| 场景 | 首版行为 |
| --- | --- |
| 文件超过 1GiB、对象长度不符 | 拒绝导入或导出，返回明确容量/完整性错误；目标文件不出现半成品 |
| 非本人环境、跨组织、路径越界或软链接逃逸 | 复用现有授权和路径错误；不签发其他主体对象的 URL |
| 用户 PUT 到 S3 失败 | 显示重试；不调用 complete，也不创建 workspace 文件 |
| 导入途中断网、超时、取消或磁盘满 | 中止流、清理暂存文件；源对象等生命周期回收 |
| complete 结果丢失 | 用户重试时可重传整个文件；同一有效 uploadId 的 complete 复用执行端回执，重启歧义按第 4 节处理 |
| 源文件不存在、是目录或导出时发生变化 | 下载准备失败，不返回下载链接 |
| 原生下载开始后断网 | 浏览器展示失败，用户重新发起；页面不显示虚假的“下载完成” |
| S3 故障、URL 过期或机器版本过旧 | 显示可操作错误；不自动无限重试，不回退整包 Base64 |

- **直接复用现有进度条与 `percent / saving` 状态**：第一阶段 0–100% 表示浏览器到 S3 的上传进度；第二阶段保持“正在保存文件”，直到 complete 成功才结束。执行端下载和落盘期间不另采集百分比，不增加进度事件、轮询或估算计时器；`lengthComputable` 为 false 时仅显示上传中的活动状态。
- 现有进度回调与按字节加权的多批次进度继续使用；旧任务取消后不能再更新界面。进度事件完成不等于 HTTP PUT 成功，必须检查 S3 响应状态，再进入落盘流程。
- 大文件下载先显示“正在准备下载”，链接可用后显示“已开始下载”；切换环境或卸载时取消尚未完成的控制请求，旧结果不更新新界面。
- 继续报告批次中已完成、失败和未执行文件；不把部分成功显示成全部成功。
- 日志记录 transferId、environmentId、操作、字节数、耗时、阶段和错误码；省略签名 URL、凭据、正文及敏感文件路径，不新增指标系统。

## 7. 实现边界、验收与回滚

变更集中在以下位置，按现有模块职责拆分，单文件不超过 500 行：

1. `packages/resources/machine`：新增传输 schema、3 个路由、Facade 编排和 S3 adapter；扩展本地/远程 BackEnd、能力校验、取消/重试分类及配置。
2. `packages/acp-link`：声明 `s3Transfer`，实现 import/export 指令，复用安全流式文件工具和既有生命周期。
3. `packages/plugin-sdk`：扩展安全流式读写与原子无覆盖提交，保留原有小文件、条件覆盖语义。
4. Machine Web API/上传 hook/下载动作与 UI 普通附件校验：只分流大文件，统一 1GiB 单文件校验；多个文件走既有顺序批次，聊天普通附件不再被旧的 92MiB 合计门槛拦截。
5. 宿主装配与部署：声明共享 S3 连接配置并注入 Machine、仅对搬运控制请求设置请求级超时；main 与根开发 Compose 增加 `oss` / `oss-init`、RCS 依赖及持久化配置。无需数据库迁移。

上线前至少验收：

1. 真实 acp-link + RustFS 链路传输 500MiB 文件，上传与下载 SHA-256 一致；本地执行端同样通过。
2. 恰好 20MiB 使用原链路，20MiB + 1 字节使用 S3；多个小文件按每批合计不超过 20MiB 分批，超过 20MiB 的单文件不进入原上传批次；恰好 1GiB 成功，1GiB + 1 字节拒绝；伪造声明长度不能绕过执行端计数和入口上限。
3. 跨组织/跨用户/跨环境使用 uploadId、路径越界、父目录及目标符号链接竞态、并发同名创建均不能破坏隔离或覆盖原内容。
4. 测试取消、断连、磁盘满、超时、HEAD/GET 间对象替换、重复 complete、执行端重启歧义和清理；错误中不含签名 URL。进度达到 100% 但 PUT 尚未成功时不能调用 complete；落盘期间保持“正在保存文件”，失败不能显示上传成功。
5. 真实测试搬运超过普通 HTTP 空闲超时后仍能成功；确认使用中的 acp-link 心跳继续正常。观察主服务与机器的内存，不随文件大小成比例增长。
6. 在部署所固定的 RustFS 版本上验证签名 PUT/GET、条件 GET、中文文件名、CORS、私有访问和生命周期执行；最新兼容矩阵不代替固定版本验收。验证 `oss → oss-init → rcs` 启动顺序、重复初始化保留对象、开发/生产数据隔离，以及临时桶过期策略不会影响其他业务桶。
7. 先运行相关测试，再运行 `bun run fastcheck`、`bun run build:web`、`bun run precheck`；同步变更 `docs/arch/12-files.md` 与部署文档后运行 `bun run docs:build`。

发布顺序：main 编排中的 OSS、初始化与入口配置 → 支持能力声明的新 acp-link → 主服务与前端。未升级的机器明确拒绝大文件，不影响原有文件操作。

回滚应用代码时关闭大文件入口；共享 OSS 与数据目录保留，不因传输功能回滚而删除实例、桶或对象。已落盘文件属于正常 workspace 文件，不逆向删除。S3 临时对象继续按生命周期回收；无需 DDL 回滚或数据迁移。

## 8. 依据

- [现有文件域与 92MiB/128MiB 约束](../arch/12-files.md)
- [部署中对象存储的实例归属](../operations/docker-topology.md)
- [Bun S3：原生客户端、签名 URL 与下载文件名](https://bun.com/docs/runtime/s3)
- [Bun 签名参数：未提供 Content-Length 约束选项](https://bun.com/reference/bun/S3FilePresignOptions)
- [Bun 请求级空闲超时](https://bun.com/docs/runtime/http/server#per-request-controls)
- [AWS S3 签名 URL 的权限与有效期语义](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html)
- [RustFS S3 兼容矩阵：按固定版本验收必要能力](https://docs.rustfs.com/en/reference/s3-compatibility)
- [MDN：XHR 上传进度与跨域预检](https://developer.mozilla.org/en-US/docs/Web/API/XMLHttpRequest/upload)
- [AWS S3：使用 key 前缀组织对象](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-prefixes.html)
- [AWS S3：生命周期可按桶内前缀限定范围](https://docs.aws.amazon.com/AmazonS3/latest/userguide/intro-lifecycle-filters.html)
