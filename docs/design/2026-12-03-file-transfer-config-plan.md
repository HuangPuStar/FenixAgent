# 文件传输配置化：收窄方案

**目标：** 按用户要求，仅将大小和超时改为启动环境配置，前端经一个只读接口取得当前值。

**实现：** 沿用现有 Machine 配置、SDK options 和 file_op；不新增依赖、任务状态或数据库。

1. RCS 保留 `RCS_FILE_TRANSFER_MAX_SIZE_MB=1024` 与 `RCS_FILE_TRANSFER_TIMEOUT_SECONDS=600`。Web 单文件及 S3 导出检查业务大小；浏览器 PUT、RCS 搬运控制、执行端分别沿用各自阶段的超时，不合并计时。
2. acp-link 启动读取 `ACP_FILE_TRANSFER_MAX_SIZE_MB=1024` 与 `ACP_FILE_TRANSFER_TIMEOUT_SECONDS=600`，快照传给 SDK，仅限制 OSS 与执行机器间的单次搬运。修改环境后重启，不动态获取或下发任务配置。
3. 保留认证 `GET /web/environments/:id/file-transfer-policy`，返回 `{maxFileBytes,uploadTimeoutMs}`，禁止缓存。前端统一上传/下载 API 在操作前读取一次，原组件只移除写死的大小检查，沿用现有错误展示。
4. 保留 UUIDv4 上传 ID、原接口 DTO、原文件错误信封和取消/回执语义；撤回 UUIDv7、上传总截止、通用错误码扩展和 UI 错误处理抽取。原大小提示仅改用配置值，不增加提示类型。
5. 修改范围为启动配置、现有检查点、上述只读接口及必要前端适配；部署模板和文档同步。默认 20MiB 分流、1GiB/10 分钟不变，调大时同步 Nginx 与 OSS 能力。

## 执行

- [x] 撤回额外行为与无关测试变更；按分段超时补一项先红后绿回归。
- [x] 核对配置真正作用于检查/计时点，前端无静态 1GiB 阻拦，旧错误展示保持。
- [x] 相关测试、fastcheck、build:web、docs:build；保留当前 worktree。
- [x] 提交前全量 precheck 通过：14266 项通过、123 项跳过、0 失败。
