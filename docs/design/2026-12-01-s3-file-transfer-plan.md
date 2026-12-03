# S3 大文件中转实现计划

> 使用 writing-plans 固定接口，按独立文件范围并行实现；先验证失败用例，再实现并验证。用户已明确要求在 worktree 开发，持续执行，不创建 commit。

**目标：** workspace 上传与单文件下载超过 20MiB 时经 S3 中转，最大 1GiB，保留现有上传进度与保存反馈。

**架构：** Machine 拥有授权和传输编排，主服务注入共享 S3 配置；file-ws 只传搬运指令，执行端通过共享安全流式工具访问文件。OSS 在 main 与根开发 Compose 内置，RCS 等待健康与初始化。

**技术栈：** Bun / Elysia / React / RustFS / 原生 S3Client，无新增 npm 依赖或数据库结构。

**规格：** [S3 中转设计](./2026-12-01-s3-file-transfer-design.md)。

## 全局约束

- 分流阈值 `20 * 1024 * 1024`，上限 `1024 * 1024 * 1024`；旧接口 92MiB、全站 108MiB body/128MiB WS 预算不改。
- 传输超时 600000ms，控制请求客户端 660000ms，签名 URL 有效 900 秒。
- key：`workspace/{organizationId}/{userId}/{environmentId}/uploads/{uuid}`，下载使用 `downloads/{uuid}`；只建私有桶 `fenix-transfers`，1 天生命周期。
- 新大文件上传不覆盖，同名 409；保留现有小文件覆盖、对外 API、预览和 ZIP 契约。
- actor 只在 Facade；无整包 Buffer/Base64/Blob；不记录签名 URL、凭据、正文或敏感文件路径。
- 不创建 commit、迁移或新公共包。公共函数与类型有文档注释，每个 test 上方有中文行为注释，禁止 `as any` 与测试内 `mock.module()`。
- 本 worktree：`/Users/liyuan/.codex/worktrees/s3-file-transfer/FenixAgent`；起点为创建 worktree 时的 HEAD。

## 固定集成接口

1. Machine `src/server/config.ts` 增加可选 `fileTransfer`：`{ endpoint: string; accessKeyId: string; secretAccessKey: string; region: string; bucket: string }`。配置/部署任务独占修改该文件。
2. 共享纯常量由 `@fenix/plugin-sdk/file-transfer-contract` 维护，Machine `src/file-transfer-contract.ts` 转出：`FILE_TRANSFER_THRESHOLD_BYTES`、`FILE_TRANSFER_MAX_BYTES`、`FILE_TRANSFER_TIMEOUT_MS`、`FILE_TRANSFER_CLIENT_TIMEOUT_MS`、`FILE_TRANSFER_URL_TTL_SECONDS`。Web 同包内直接引用，不从后端 barrel 导入。
3. 新 Web 路径与 DTO 按规格：POST `/web/environments/:environmentId/file-uploads` `{size}` → `{uploadId,uploadUrl,expiresAt}`；POST `/file-uploads/:uploadId/complete` `{path,size}` → 既有上传 DTO；POST `/file-downloads` `{path}` → `{downloadUrl,fileName,size,expiresAt}`。
4. SDK 新出口 `@fenix/plugin-sdk/workspace-file-transfer`：
   - `importWorkspaceFile(workspace, params, options?)`，params 为 `{path,downloadUrl,expectedSize,expectedEtag}`，options 为 `{signal?,opId?,onCommitted?}`，返回 `{name,path,size,version}`；首次发布才触发提交回调。
   - `exportWorkspaceFile(workspace, params, options?)`，params 为 `{path,uploadUrl,maxBytes}`，options 同上，返回 `{name,size}`。
   - 单执行端并发 1，错误 code 为 `FILE_TRANSFER_BUSY`、`TRANSFER_HTTP_ERROR`、`TRANSFER_SIZE_MISMATCH`、`TRANSFER_SOURCE_CHANGED`、`EFBIG` 或已有文件系统 code；错误 message 不含 URL。
5. file_op 为 `import_file` / `export_file`，params 增加 `environmentId`，`op_id`、actor_id/source 沿用现有帧。能力为可选 boolean `s3Transfer`；旧机器未声明则拒绝大文件。后端任务独占 Machine 的 WS 类型、注册、取消与重试分类；主任务独占 acp-link。

## 审查重点

1. UUID 跨组织/用户/环境重用不得访问其他主体的对象；size 与 key 不能由客户端绕过。
2. 暂存期间父目录/目标变成软链接、同名并发创建，均不能越界或覆盖。
3. XHR 100% 或 S3 PUT 失败不得提前完成；取消/切环境不得触发后续 complete 或更新新任务。
4. 搬运超过 Bun 默认空闲超时仍可完成，但 10 分钟上限、断连、关闭须释放流与 pending。
5. 生命周期只作用于临时桶；重复初始化不得清空数据或使用生产默认密钥。

## 任务 1：安全流式执行与 acp-link（主任务）

**文件：** plugin-sdk 的 secure-workspace-upload、workspace-file-streams、workspace-file-transfer、package.json 与测试；acp-link file-operations、server 注册能力及相关测试。

- [x] 先写测试：真实 HTTP PUT/GET 与文件系统的字节一致性；安全暂存、原子不覆盖、长度不足/超限、取消、父目录 symlink、重复 opId、HTTP 错误不泄露 URL。
- [x] 运行 `bun test packages/plugin-sdk/src/__tests__/workspace-file-transfer.test.ts` 确认失败。
- [x] 在既有 fd-relative 安全原语中补充流式写/读与无覆盖提交，新增 SDK HTTP 搬运出口；现有小文件逻辑不重写。
- [x] acp-link 接入两条指令与能力，沿用 activeFileOps 取消和文件事件。
- [x] 局部测试通过，真实 500MiB 与 1GiB 经 S3、Machine file-ws、acp-link 往返 SHA-256 一致。Linux 非特权 ARM64 实测匿名 fd 发布。

## 任务 2：Machine 后端（独立实现者）

**文件：** Machine `src/**`（除 config.ts 与测试装配配置）、现有路由/Facade/执行后端与 WS；不修改 acp-link、plugin-sdk 或宿主配置。

- [x] 先写行为测试，覆盖授权隔离、真实 S3 HEAD/条件读取边界、同名冲突、能力/取消/重试分类与响应 DTO；运行并确认失败。
- [x] 创建纯常量与 S3 adapter；使用固定 SDK 接口完成 LocalBackend，使用既有 file_op 完成 RemoteBackend。
- [x] 补齐 Facade 编排、3 条认证路由、OpenAPI、错误清理和请求级长超时。
- [x] 验证端到端路由与受影响 Machine 测试，结果写入本任务报告。

## 任务 3：Web 分流与体验（独立实现者）

**文件：** Machine `web/**`、UI 普通附件/文件选择器校验与相关 Web 测试；不修改后端、配置或部署。

- [x] 先写失败测试：20MiB / 20MiB+1 分流、统一 20MiB 小文件分批、大文件 XHR → complete、S3 失败/取消不 complete、原生 URL 下载。
- [x] 保持 uploadFiles 入口及现有 percent/saving 语义；API 文件接近上限时只按传输职责拆分相关代码。
- [x] 调整普通附件、文件区与选择器的 1GiB 上限，保留图片内联上限；大文件覆盖提示改名。
- [x] 相关 Web 测试通过，最终交由主任务运行 build:web 与全量门禁。

## 任务 4：OSS 配置与 Compose（独立实现者）

**文件：** apps/server env/bootstrap 配置；Machine config.ts；根/main Compose、OSS 初始化与入口配置、生成 env 模板；运维文档。

- [x] 检查现有初始化方式，测试配置完整/部分/未配置行为，并验证 Compose 解析结果与初始化的真实副作用。
- [x] 宿主声明 `RCS_S3_ENDPOINT/ACCESS_KEY_ID/SECRET_ACCESS_KEY/REGION`，Machine 声明 `RCS_FILE_TRANSFER_S3_BUCKET`；投影为固定的 fileTransfer 配置。
- [x] main 与根开发 Compose 内置 oss/oss-init，RCS depends_on，持久化 ./oss-data；初始化幂等配置私有桶、CORS、1 天生命周期。
- [x] 提供浏览器/机器可访问的 HTTPS 入口配置与传输桶 1GiB 请求上限；不暴露管理凭据。
- [x] 重新生成 env 模板，运行配置/部署相关检查，更新运维说明；不修改设计与计划文件。

## 任务 5：集成、审查与交付（主任务）

- [x] 独立任务报告与 diff 自检，修复类型/边界/错误映射问题，更新 docs/arch/12-files.md 的事实契约。
- [x] 相关测试、`bun run fastcheck --no-tests`、`bun run build:web`、`bun run precheck`、`bun run docs:build` 全部通过。fastcheck 执行静态门禁；precheck 执行同源门禁及三批全量测试，避免重复跑全量。
- [x] 使用真实 RustFS/本地与 acp-link 通道验证 500MiB、1GiB SHA-256；取消清理、无覆盖与私有暂存由真实 HTTP/fs 回归验证。未宣称已完成生产域名、受信证书或跨日过期验收。
- [x] 单独派发整体代码审查，修复 8 项 Important 与进度显示问题，补充回归并经定向复核关闭。
- [x] 交付记录包含 worktree、改动、验证与实际限制；保留 worktree 供用户审阅，不提交、不合并、不发布。
