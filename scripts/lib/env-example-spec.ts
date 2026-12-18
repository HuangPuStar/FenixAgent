/**
 * env 模板的**声明式数据**：键的渲染输入形状、宿主键的手写注记、三份模板的场景差异。
 *
 * 与 `scripts/generate-env-example.ts` 分开是职责边界：这里只放「哪些键、怎么描述」，生成器只负责
 * 「探测声明面、渲染、比对漂移」。数据会长在键的个数上（当前声明面 98 键），逻辑不会，混在一起会让
 * 两边都难以定位。
 *
 * 采集时**两个方向都报错**：新键缺注记、注记对应不到键，都在 `collectHostEntries()` 里当场失败——漏写
 * 与多写的后果都是静默的，把维护动作压成一次明确失败，而不是无声漂移。
 */

import { ENGINE_TYPES } from "../../apps/server/src/services/config/types";

/** 模板里一个声明键的渲染输入。 */
export interface EnvEntry {
  readonly key: string;
  /** 声明方：宿主文件名或模块 id，渲染时作为分组标题。 */
  readonly owner: string;
  /** 未设置即启动失败。 */
  readonly required: boolean;
  /** 代码默认值（已渲染成单行文本）；无默认值时 undefined。 */
  readonly defaultValue: string | undefined;
  /** 默认值本身含换行，无法压进单行 `KEY=value`。 */
  readonly multilineDefault: boolean;
  readonly secret: boolean;
  readonly restartRequired: boolean;
  /** 一句话说明：取声明 description 的首句，完整说明留在声明处。 */
  readonly description: string;
}

/** 声明面之外、该场景确有消费方的键；给出消费者，避免它们随模板重写静默消失。 */
export interface UndeclaredKey {
  readonly key: string;
  readonly description: string;
  /** 消费方（文件路径）；写在注释里，供后续把它补进声明面的人定位。 */
  readonly consumer: string;
}

/** 一份模板的场景差异；清单主体由声明面渲染，这里只放差异。`overrides` 是「键 → 场景注记」。 */
export interface EnvTemplate {
  readonly path: string;
  readonly title: string;
  readonly preamble: readonly string[];
  /**
   * 渲染输入的面：`app`（默认）是应用声明面（宿主 + 模块 envDefinitions）；`deploy` 是部署面
   * （deploy.sh 的开关与编排的变量插值），由生成器从 docker/ 与 compose 发现，与声明面无关。
   */
  readonly surface?: "deploy";
  readonly overrides?: Readonly<Record<string, string>>;
  /** 场景默认值覆盖：只改变模板展示的默认值，键声明与校验仍以代码为准。 */
  readonly defaultOverrides?: Readonly<Record<string, string>>;
  readonly undeclared?: readonly UndeclaredKey[];
}

/**
 * 宿主键的说明与密钥标记。
 *
 * 为什么是一张手写表：`apps/server/src/env.ts` 只导出 `parseEnv` / `Env`，schema 对象没有导出
 * （`assembly-env.test.ts` 同样只能靠探测拿键集合），zod 里也没有「这是不是密钥」这一维。漏写或多写的后果都是
 * 静默的，因此采集时会在两个方向都报错，把维护动作压成一次明确的失败，而不是无声漂移。
 */
export const HOST_ENV_NOTES: Readonly<Record<string, { readonly description: string; readonly secret?: boolean }>> = {
  DATABASE_URL: { description: "PostgreSQL 连接串；缺失即启动失败。", secret: true },
  RCS_API_KEYS: {
    description:
      "skill 下载 token 的 HMAC 签名密钥；逗号分隔多把，首个用于签名；未设置时用本地兜底值（公开值，生产必须覆盖）。",
    secret: true,
  },
  RCS_SYSTEM_API_KEYS: {
    description: "/api/system/* 管理端点（建用户、建组织、签发用户级 API Key）使用的系统级密钥；逗号分隔。",
    secret: true,
  },
  OTEL_SDK_DISABLED: { description: "显式关闭观测；未配置 endpoint 同样关闭。" },
  OTEL_SERVICE_NAME: { description: "服务端稳定服务名。" },
  OTEL_RESOURCE_ATTRIBUTES: { description: "允许的 namespace、环境与主机资源属性；实例与版本由入口生成。" },
  OTEL_EXPORTER_OTLP_ENDPOINT: { description: "Collector OTLP/HTTP 基址；不配置时不导出。" },
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: { description: "链路完整 OTLP URL。" },
  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: { description: "指标完整 OTLP URL。" },
  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: { description: "日志完整 OTLP URL。" },
  OTEL_EXPORTER_OTLP_PROTOCOL: { description: "固定使用 http/protobuf。" },
  OTEL_EXPORTER_OTLP_HEADERS: { description: "Collector 服务端凭据；不会下发浏览器。", secret: true },
  OTEL_EXPORTER_OTLP_TIMEOUT: { description: "单次导出超时（毫秒）。" },
  OTEL_TRACES_EXPORTER: { description: "链路导出器 otlp 或 none。" },
  OTEL_METRICS_EXPORTER: { description: "指标导出器 otlp 或 none。" },
  OTEL_LOGS_EXPORTER: { description: "日志导出器 otlp 或 none。" },
  OTEL_METRIC_EXPORT_INTERVAL: { description: "指标导出周期（毫秒）。" },
  OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: { description: "固定累计指标语义。" },
  OTEL_TRACES_SAMPLER: { description: "父级一致比例采样。" },
  OTEL_TRACES_SAMPLER_ARG: { description: "链路采样率；不影响指标计数。" },
  OTEL_NODE_ENABLED_INSTRUMENTATIONS: { description: "自动插件允许列表 pg,ioredis,pino。" },
  NODE_ENV: { description: "运行环境标识。" },
  RCS_HOST: { description: "HTTP 监听地址。" },
  RCS_PORT: { description: "HTTP 监听端口。" },
  RCS_CORS_ORIGIN: { description: "允许的跨域来源；`*` 或逗号分隔列表。" },
  RCS_BASE_URL: {
    description: "服务公开基址；日志、spawn 的 acp-link 与 better-auth 的回退基址。",
  },
  RCS_VERSION: { description: "版本号；由构建或镜像注入。" },
  RCS_APPLICATION_ROOT: { description: "应用根目录的绝对路径；用于定位 bundle 之外的静态资源。" },
  RCS_ASSEMBLY_PROFILE_PATH: {
    description: "装配 profile 的绝对路径；未设置时用应用根下的 deploy/assembly/ce.json（CE 入口）。",
  },
  APP_BRAND_NAME: { description: "前端品牌名。" },
  APP_LOGO_PATH: { description: "前端 logo 路径；空串表示使用内置品牌资源。" },
  RCS_WS_MAX_PAYLOAD_MB: { description: "单条 WebSocket 消息上限（MiB），最高128；文件实际大小上限92MiB。" },
  RCS_DISABLE_SCHEDULER: { description: "跳过启动时的 schedulerService.start()；不是全局只读模式。" },
  RCS_FILE_WS_IDLE_TIMEOUT_MS: { description: "file-ws 多久没有心跳即判定为僵尸连接（毫秒）。" },
  RCS_FILE_WS_SWEEP_INTERVAL_MS: { description: "file-ws 僵尸连接巡检间隔（毫秒）。" },
  RCS_FILE_WS_SWEEP_ENABLED: {
    description: "是否启用 file-ws 僵尸巡检；默认关闭，旧机器端未实现 keep_alive 时会被误判，需灰度开启。",
  },
  RCS_FILE_WS_MAX_PAYLOAD_MB: { description: "file-ws双向消息上限（MiB），最高128；上传及下载文件实际大小上限92MiB。" },
  RCS_DISABLE_SIGNUP: { description: "关闭前端自助注册：隐藏注册入口并拒绝新用户注册。" },
  RCS_DEFAULT_MACHINE_ID: { description: "默认远端执行节点 ID（mach_ 前缀）；agent config 未绑定 machineId 时使用。" },
  // 取值清单来自 `ENGINE_TYPES`（引擎槽位的唯一真相在 `services/config/types.ts`），不手抄，避免增删引擎时静默漂移。
  RCS_DEFAULT_ENGINE_TYPE: {
    description: `本地执行的默认引擎类型；可选：${ENGINE_TYPES.join("、")}；未设置时按 peri。`,
  },
  RCS_DISABLE_LOCAL_EXECUTION: { description: "禁用 local-default 本地节点；true 后所有实例必须路由到远端 machine。" },
  RCS_AGENT_INHERITED_ENV_PATTERNS: {
    description:
      "Agent 子进程额外继承的变量名模式，逗号分隔、区分大小写，支持 * 和 ?。匹配的值对该进程启动的所有相关 Agent 可见。",
  },
  RCS_REDIS_URL: { description: "Redis 连接串；未设置时缓存回退为进程内 Map。", secret: true },
  RCS_REDIS_PASSWORD: { description: "Redis 密码。", secret: true },
  RCS_REDIS_CLUSTER: { description: "Redis Cluster 取值；设置后优先于单实例模式。" },
  RCS_S3_ENDPOINT: {
    description:
      "浏览器、主服务与机器均可达的 HTTP/HTTPS S3 origin，不带用户信息、路径、query 或 fragment；四项 RCS_S3_* 连接配置必须同时提供，纯源码全无配置时禁用大文件中转。",
  },
  RCS_S3_ACCESS_KEY_ID: {
    description: "S3 应用访问 key；仅授权临时桶 workspace 前缀的 GetObject 和 PutObject。",
    secret: true,
  },
  RCS_S3_SECRET_ACCESS_KEY: { description: "S3 应用随机密钥；不得使用 OSS 管理员凭据。", secret: true },
  RCS_S3_REGION: { description: "S3 签名 region；主栈 Compose 默认 us-east-1，源码运行需显式配置。" },
  RCS_DB_POOL_MAX: { description: "PostgreSQL 连接池上限。" },
  RCS_DB_IDLE_TIMEOUT_SECONDS: { description: "连接空闲多久被回收（秒）。" },
  RCS_DB_CONNECT_TIMEOUT_SECONDS: { description: "建立连接的超时（秒）。" },
  RCS_DB_MAX_LIFETIME_SECONDS: { description: "连接最长存活时间（秒）。" },
  RCS_DB_IDLE_IN_TRANSACTION_TIMEOUT_SECONDS: { description: "事务内空闲超时（秒）。" },
  RCS_DB_LOCK_TIMEOUT_SECONDS: { description: "锁等待超时（秒）。" },
};

/** 日志族的键由 `packages/logger` 直读、尚未进声明面；两份模板都要保留它们的落点。 */
export const LOGGER_UNDECLARED: readonly UndeclaredKey[] = [
  {
    key: "LOG_LEVEL",
    description: "日志级别（debug / info / warn / error），同时作用于控制台与文件输出。",
    consumer: "packages/logger",
  },
  {
    key: "LOG_FORMAT",
    description: "控制台日志格式（pretty / json）；容器编排通常在 environment 里固定为 json。",
    consumer: "packages/logger",
  },
  { key: "LOG_DIR", description: "滚动日志目录。", consumer: "packages/logger" },
  { key: "LOG_RETENTION_DAYS", description: "日志保留天数；设为 <= 0 关闭清理。", consumer: "packages/logger" },
];

/**
 * 主服务自带的基础服务凭据：键落在主服务 env（生产 `docker/main/.env`；dev 是仓库根 `.env`，容器编排与
 * 本地源码开发共用同一份）。基础服务内联在主服务编排里，只有主服务一个消费方——依赖目录各自自带实例
 * （docker/litellm/ 的 litellm-postgres、docker/ragflow/ 的 ragflow-mysql、docker/workflow/ 的 mysql），
 * 凭据写在各自目录的 `.env`。
 */
export const BASE_SERVICE_UNDECLARED: readonly UndeclaredKey[] = [
  {
    key: "OSS_ROOT_ACCESS_KEY",
    description: "主栈 RustFS 管理员访问 key；必须随机生成且与应用 key 不同，仅供 OSS 与初始化 job 使用。",
    consumer: "docker-compose.yml（dev）、docker/main/docker-compose.yml（生产）",
  },
  {
    key: "OSS_ROOT_SECRET_KEY",
    description: "主栈 RustFS 管理员随机密钥，至少 32 字符；建议 openssl rand -hex 32，不得提交。",
    consumer: "docker-compose.yml（dev）、docker/main/docker-compose.yml（生产）",
  },
  {
    key: "OSS_CORS_ORIGINS",
    description: "OSS 精确控制台 origin，逗号分隔；缺省使用 RCS_BASE_URL，Vite 开发可另加 http://localhost:5173。",
    consumer: "docker/main/init-oss.sh",
  },
  {
    key: "POSTGRES_PASSWORD",
    description: "基础服务 PostgreSQL 的口令；编排用它拼容器内连接串，改这里也要改已初始化数据库的口令。",
    consumer: "docker-compose.yml（dev）、docker/main/docker-compose.yml（生产）",
  },
];

/** 部署模板分组标题（同时是渲染顺序）：依赖开关 → 主服务可选服务。 */
export const DEPLOY_OWNER_SWITCHES = "依赖开关（docker/deploy.env）";
export const DEPLOY_OWNER_MAIN_SERVICES = "主服务可选服务（随主服务启动）";

export const DEPLOY_OWNER_ORDER: readonly string[] = [DEPLOY_OWNER_SWITCHES, DEPLOY_OWNER_MAIN_SERVICES];

/**
 * 主服务生产编排（docker/main/docker-compose.yml）里以变量插值形式引用的键。
 *
 * 取值写在主服务自己的 env（生产 `docker/main/.env`、dev 仓库根 `.env`），不进入部署模板。
 * 集合由生成器从编排发现，两个方向都报错：编排新增键而这里没有、这里的键已不在编排中。
 */
export const DEPLOY_INTERPOLATION_KEYS: readonly string[] = [
  "APP_BRAND_NAME",
  "APP_LOGO_PATH",
  "FENIX_HTTP_PORT",
  "POSTGRES_PASSWORD",
  "POSTGRES_PORT",
  "OSS_ROOT_ACCESS_KEY",
  "OSS_ROOT_SECRET_KEY",
  "OSS_HTTP_PORT",
  "OSS_CORS_ORIGINS",
  "RCS_S3_ENDPOINT",
  "RCS_S3_ACCESS_KEY_ID",
  "RCS_S3_SECRET_ACCESS_KEY",
  "RCS_S3_REGION",
  "RCS_FILE_TRANSFER_S3_BUCKET",
  "RCS_FILE_TRANSFER_MAX_SIZE_MB",
  "RCS_FILE_TRANSFER_TIMEOUT_SECONDS",
  "RCS_API_KEYS",
  "RCS_BASE_URL",
  "RCS_DISABLE_SCHEDULER",
  "RCS_IMAGE_TAG",
  "RCS_SECRET_ENCRYPTION_KEY",
  "OTEL_RESOURCE_ATTRIBUTES",
  "REGISTRY_SECRET",
];

/**
 * 主服务编排里以 compose profile 门控的可选服务开关。这是 docker/deploy.sh 里 `MAIN_OPTIONAL_FEATURES`
 * 的镜像——后者是开关名到 `--profile` 的实际接线处，改一处必须改两处；
 * `scripts/__tests__/env-example-generator.test.ts` 逐项比对两边。
 */
export const MAIN_FEATURE_SWITCHES: readonly { readonly name: string; readonly description: string }[] = [
  {
    name: "REDIS",
    description: "Redis 缓存与 Y.Doc 快照持久化（消费方只有主服务 rcs）；未启用时缓存回退进程内 Map。",
  },
];

/** 三份产出的场景差异；覆盖键是否正确由 {@link assertTemplateOverrides} 兜住，拼错键名不会静默失效。 */

/**
 * 声明面之外、两份应用面模板共用的键：日志族与基础服务凭据。
 * 两份模板（本地开发 `.env.example` 与主服务生产 `docker/main/.env.example`）的 undeclared 必须一致，
 * 共用一个常量避免逐份抄写后漂移。声明面补上这些键时，{@link assertTemplateOverrides} 会当场报错。
 *
 * `RCS_URL` / `RCS_TENANT_ID` **刻意不在此列**：唯一读取点是节点容器里的 `acp-runtime-cli`，主服务进程零
 * 消费者，列在主服务 env 里既不生效，又让节点误以为可以从主服务配置取值。两个键归执行节点目录
 * （`docker/sandbox-*` 各自的 `.env` 与编排）。口径与 `apps/server/src/env.ts` 对 `RCS_CCB_COMMAND` 的既有
 * 处理一致：容器侧部署配置不进宿主 env 声明面，也不进主服务 env 模板。
 */
const APP_UNDECLARED: readonly UndeclaredKey[] = [...LOGGER_UNDECLARED, ...BASE_SERVICE_UNDECLARED];

/**
 * 主服务生产模板额外列出的编排键：`RCS_IMAGE_TAG` 只被 docker/main 编排消费，不是应用环境变量，
 * 但它是 `up` / `deploy` 的必填发布 pin；写进生产模板，`init` 后部署方能看到并取消注释。
 */
const MAIN_UNDECLARED: readonly UndeclaredKey[] = [
  ...APP_UNDECLARED,
  {
    key: "RCS_IMAGE_TAG",
    description: "生产主服务镜像 tag；CI 产出 sha-<commit> 后填入，up / deploy 前缺失会校验失败。",
    consumer: "docker/main/docker-compose.yml",
  },
];

export const ENV_TEMPLATES: readonly EnvTemplate[] = [
  {
    path: ".env.example",
    title: "FenixAgent 本地开发环境变量（生成物）",
    preamble: [
      "以本文件为起点创建本地配置：`cp .env.example .env`；Bun 启动时自动读取仓库根的 .env。",
      "本文件由 `bun run scripts/generate-env-example.ts` 生成，勿手改（`precheck` 的 env-example 步骤按字节比对）。",
      "",
      "覆盖面 = 宿主 apps/server/src/env.ts 的自有键 + 全部模块 fenix.module.ts 的 envDefinitions，不按 assembly",
      "profile 过滤：部署要能配全，缺一个键就等于该旋钮只能靠代码默认值；键与逐键说明的真相来源就是这些声明处。",
      "",
      "键行一律是注释行：按需取消注释并填写，其余键走代码默认值。元信息含义：必填=未设置即启动失败；默认=未设置",
      "时生效的代码默认值；改值需重启=该值在装配期被固化。密钥类键不写任何取值——本地开发用 `openssl rand -hex 16`",
      "一类方式自行生成。",
    ],
    overrides: {
      DATABASE_URL:
        "本地开发可用 `docker compose up -d postgres` 起的实例（库/用户/口令见仓库根 docker-compose.yml）；本模板不写连接串样例。",
      RCS_API_KEYS: "未设置时用本地兜底值（公开值，只够本地跑起来）；生产必须是长随机值，且不得提交。",
      RCS_BASE_URL: "本地开发通常填 http://localhost:3000。",
      RCS_DEFAULT_ENGINE_TYPE: "DSH 通过远端 sandbox-dsh 以 ccb 槽位注册，不支持填写 dsh。",
    },
    undeclared: APP_UNDECLARED,
  },
  {
    path: "docker/main/.env.example",
    title: "FenixAgent 主服务部署环境变量（生成物）",
    preamble: [
      "用法：`./docker/deploy.sh init` 把它落成同目录的 .env（已存在则不覆盖），或在本目录 `cp .env.example .env`。",
      "本文件与 docker/main/docker-compose.yml 同目录（落成后即 `docker/main/.env`）：compose 的项目目录就是这里，",
      "变量插值与 `env_file` 都读同目录的 `.env`（目标机上不必指定 `--env-file`，也不依赖仓库根 .env）。",
      "本文件由 `bun run scripts/generate-env-example.ts` 生成，勿手改（`precheck` 的 env-example 步骤按字节比对）。",
      "",
      "覆盖面 = 宿主 apps/server/src/env.ts 的自有键 + 全部模块 fenix.module.ts 的 envDefinitions；键与逐键说明的",
      "真相来源就是那些声明处。键行一律是注释行：按需取消注释并填写，其余键走代码默认值。元信息含义：必填=未设置",
      "即启动失败；默认=未设置时生效的代码默认值；改值需重启=该值在装配期被固化。密钥类键不写任何取值——生产用",
      "`openssl rand -hex 32` 一类方式自行生成，且不得提交。",
    ],
    overrides: {
      DATABASE_URL:
        "容器部署时由编排的 `environment` 显式给出（`postgres://rcs:…@postgres:5432/rcs`，优先级高于本文件），本键只在绕过容器直跑源码时才需要。",
      RCS_API_KEYS:
        "生产必须是长随机值（`openssl rand -hex 32`）——编排的缺省值是公开的本地兜底值，不得带进生产；空串按校验失败处理，且不得提交。",
      RCS_BASE_URL: "填部署方可达的对外地址（如 https://agent.example.com）：影响生成的回链与 skill 下载链接。",
      OTEL_RESOURCE_ATTRIBUTES:
        "主服务编排在容器环境显式注入 production；staging 等环境必须显式覆盖 deployment.environment.name，不能沿用 development。" +
        "绕过编排直接跑源码时按代码默认 development。",
      RCS_DEFAULT_ENGINE_TYPE: "DSH 通过远端 sandbox-dsh 以 ccb 槽位注册，不支持填写 dsh。",
      WORKFLOW_V2_PLATFORM_ACCOUNT_EMAIL:
        "docker 部署由 `./docker/deploy.sh` 在 init / up / deploy 时按主机名生成并固化（写入本文件、之后不再改动）；" +
        "独立部署须自行填部署方可控的邮箱，并登记为保留账号（见 docker/workflow/README.md §5）。",
    },
    defaultOverrides: {
      OTEL_RESOURCE_ATTRIBUTES: "service.namespace=fenix,deployment.environment.name=production",
    },
    undeclared: MAIN_UNDECLARED,
  },
  {
    path: "docker/deploy.env.example",
    title: "FenixAgent 部署配置模板（生成物）",
    surface: "deploy",
    preamble: [
      "用法：`./docker/deploy.sh init` 把它复制成 docker/deploy.env（已存在则不覆盖）；deploy.env 不进版本控制。",
      "本文件由 `bun run scripts/generate-env-example.ts` 生成，勿手改（`precheck` 的 env-example 步骤按字节比对）。",
      "",
      "覆盖范围 = docker/deploy.sh 的配置面：依赖开关（按 docker/ 下带 docker-compose.yml 的目录发现，与脚本的",
      "目录发现同源）与主服务编排里以 profile 门控的可选服务开关。主服务的应用配置、密钥与编排插值键（如端口）",
      "写进主服务 env（生产 docker/main/.env、dev 仓库根 .env），本文件不列。",
      "",
      "键行一律是注释行：不写就等于用脚本与 compose 的缺省行为（未列出的依赖不启动），要改再取消注释。",
      "镜像版本不在这里：第三方镜像固定写在各自 compose；主服务 rcs 的 tag 由 docker/main/.env 的 RCS_IMAGE_TAG 显式提供（CI 产出的 sha-<commit>）。",
      "权威文档：docs/operations/docker-topology.md（§7 配置、§8 env 规范）。",
    ],
  },
];
