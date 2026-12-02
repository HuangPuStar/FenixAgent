import { isAbsolute } from "node:path";
import { z } from "zod/v4";
import { ENGINE_TYPES } from "./services/config/types";
import { telemetryEnvSchema } from "./telemetry/config";

const databaseConnectionPoolSchema = z.object({
  RCS_DB_POOL_MAX: z.coerce.number().int().positive().default(20),
  RCS_DB_IDLE_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(60),
  RCS_DB_CONNECT_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(30),
  RCS_DB_MAX_LIFETIME_SECONDS: z.coerce.number().int().positive().default(3600),
  RCS_DB_IDLE_IN_TRANSACTION_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(150),
  RCS_DB_LOCK_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(5),
});

/** PostgreSQL 连接池的运行时配置。 */
export type DatabaseConnectionPoolConfig = z.infer<typeof databaseConnectionPoolSchema>;

/**
 * 解析数据库连接池配置。
 *
 * 数据库 client 会在应用入口执行完整环境校验前被 ESM 静态导入，因此需要独立解析
 * 此配置子集；完整 `envSchema` 复用同一份 schema，避免两处默认值或校验规则漂移。
 */
export function parseDatabaseConnectionPoolConfig(input: unknown = process.env): DatabaseConnectionPoolConfig {
  return databaseConnectionPoolSchema.parse(input);
}

/**
 * 未设置 `RCS_API_KEYS` 时的本地开发兜底签名密钥，只为让零配置的本地实例起得来。
 *
 * **这是公开值**（写在源码里）：用它签发的 skill 下载令牌任何人都能伪造，生产必须覆盖为长随机值
 * （`openssl rand -hex 32`）。dev 与生产两份编排给出同名兜底值，三处必须同值。
 */
export const LOCAL_DEV_API_KEY = "rcs-local-dev-signing-key";

/**
 * 宿主进程自身运行参数的 env schema。
 *
 * **模块专属变量不在这里**：自 1.7 C 块起，有唯一模块 owner 的部署变量由该模块的 `fenix.module.ts` 经
 * `envDefinitions` 声明——agent-runtime 的
 * 运行态旋钮与 workspace 根、knowledge 的 RAGFlow/Gotenberg、sandbox 与 model-management 的整族配置、
 * machine 的 file-ws 治理项、identity 的认证项、workflow 的工具目录与签名密钥、
 * agent-config 的生成模型与观测透传等。声明与校验仍统一在启动期由 `loadServerEnv()` 汇总
 * （`./env-loader.ts`），宿主消费点经 `readDeclaredEnv()` 取值。
 *
 * **同名键不得两处声明**：`assertNoHostKeyOverride()` 会在启动期直接拒绝，部署也会失败。要改哪个变量就去
 * 它的 owner 模块改，不要往本文件加回同名行——本文件里留下的只有宿主自身参数与多模块共享键
 * （见 `config.ts` 的 `buildConfig` 说明与 agent-runtime manifest 的「不迁的兄弟键」）。
 *
 * 1.7 C 块收尾另删了四个**零消费者**的传输层参数键（`RCS_POLL_TIMEOUT` / `RCS_HEARTBEAT_INTERVAL` /
 * `RCS_WS_IDLE_TIMEOUT` / `RCS_DISCONNECT_TIMEOUT`）——它们的宿主字段已无任何读取点，理由与重建条件见
 * `config.ts` 的同名说明，不要加回。
 */
const envSchema = databaseConnectionPoolSchema.extend(telemetryEnvSchema.shape).extend({
  // ── 必填 ──
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  // 宿主 schema 里唯一带兜底值的键：本地零配置可起，生产由编排显式覆盖（见 CLAUDE.md「环境变量」）。
  // 不给 `""` 做归一（不像 workflow-v2 的能力键）：容器传递路径写的是 `:-兜底值`，不会透传空串；
  // 真写了空串就按校验失败暴露，而不是静默退回兜底值。
  RCS_API_KEYS: z.string().min(1).default(LOCAL_DEV_API_KEY),
  RCS_SYSTEM_API_KEYS: z.string().optional(),

  // ── 可选：服务器 ──
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  RCS_HOST: z.string().default("0.0.0.0"),
  RCS_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  RCS_CORS_ORIGIN: z.string().default("*"),
  RCS_BASE_URL: z.string().default(""),
  RCS_VERSION: z.string().default("0.1.0"),
  // Bun bundle 输出在应用源码目录外，静态资源需通过此绝对根目录定位，避免依赖启动 cwd。
  RCS_APPLICATION_ROOT: z
    .string()
    .min(1)
    .refine(isAbsolute, "RCS_APPLICATION_ROOT must be an absolute path")
    .optional(),
  // 装配 profile 的路径：缺省即应用根下的固定 profile `<RCS_APPLICATION_ROOT>/deploy/assembly/ce.json`
  // （CE 入口）。部署面用该键选定其它 assembly profile（换产品线、灰度、受部署平台保护的只读挂载文件）。
  // 同样要求绝对路径：相对路径随启动 cwd 漂移，读到的可能不是部署方以为的那一份。
  RCS_ASSEMBLY_PROFILE_PATH: z
    .string()
    .min(1)
    .refine(isAbsolute, "RCS_ASSEMBLY_PROFILE_PATH must be an absolute path")
    .optional(),
  APP_BRAND_NAME: z.string().default("Fenix"),
  APP_LOGO_PATH: z.string().default(""),

  // ── 可选：HTTP/WebSocket ──
  RCS_WS_MAX_PAYLOAD_MB: z.coerce.number().int().positive().max(128).default(128),
  RCS_DISABLE_SCHEDULER: z
    .string()
    .default("false")
    .transform((value) => value === "true"),

  // ── 可选：file-ws 心跳巡检（P0-1）──
  // keep_alive 间隔 ≤30s 是跨仓库软契约（acp-link 独立仓库），3 倍间隔（90s）判定僵尸；
  // 巡检间隔 30s。默认关闭：旧机器端未实现 keep_alive 或间隔 >90s 时会被误判僵尸，
  // 需灰度逐步开启（见 docs/arch/12-files.md §7.4）。
  RCS_FILE_WS_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(90000),
  RCS_FILE_WS_SWEEP_INTERVAL_MS: z.coerce.number().int().positive().default(30000),
  RCS_FILE_WS_SWEEP_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v === "true"),

  // ── 可选：file-ws 载荷上限（P1-11a，D12）──
  // 双向统一为128MiB消息预算：92MiB文件经Base64后约122.67MiB，剩余空间留给协议元信息。
  // 不允许配置超过机器端 Bun WS 客户端的128MiB接收上限；实际文件硬上限独立固定为92MiB。
  // 默认值须与 machine 包 file-ws-payload.ts 的 DEFAULT_FILE_WS_MAX_PAYLOAD_MB 保持一致。
  RCS_FILE_WS_MAX_PAYLOAD_MB: z.coerce.number().int().positive().max(128).default(128),

  // ── 可选：认证 ──
  RCS_DISABLE_SIGNUP: z
    .string()
    .default("false")
    .transform((v) => v === "true"),

  // ── 可选：引擎 ──
  // 默认 fallback 机器 ID。agent config 未绑定 machineId 时使用此机器替代 local-default
  // preprocess 归一空串：docker-compose 的 `${RCS_DEFAULT_MACHINE_ID:-}` 在 .env 未设置时
  // 会透传空串（而非 undefined），若不归一将触发下方 regex 校验导致服务拒绝启动。
  RCS_DEFAULT_MACHINE_ID: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z
      .string()
      .regex(/^mach_/, "RCS_DEFAULT_MACHINE_ID must start with 'mach_'")
      .optional(),
  ),

  // 本地执行（local-default）的默认引擎类型，缺省 peri；设置后覆盖硬编码默认值
  RCS_DEFAULT_ENGINE_TYPE: z.enum(ENGINE_TYPES).optional(),
  // 禁用 local-default 本地节点。设为 "true" 后所有实例必须路由到远程 machine
  RCS_DISABLE_LOCAL_EXECUTION: z
    .string()
    .default("false")
    .transform((v) => v === "true"),

  // ccb 槽位的引擎命令（原 `RCS_CCB_COMMAND` / `RCS_CCB_ARGS`）不在本 schema 声明：它们是 daemon /
  // 容器侧部署配置——唯一读取点是容器内的 `acp-runtime-cli`，宿主进程内零消费者，声明在这里既不被读取
  // 又会被误认作宿主生效的开关。键仍保留在 `docker/sandbox-dsh/docker-compose.yml` 与部署文档中。

  // ── 可选：Redis 缓存 ──
  RCS_REDIS_URL: z.string().optional(),
  RCS_REDIS_PASSWORD: z.string().optional(),
  RCS_REDIS_CLUSTER: z.string().optional(),

  // 连接属于宿主共享基础设施；桶名由资源 owner 声明。空串来自 Compose 的可选透传。
  RCS_S3_ENDPOINT: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z
      .string()
      .refine((value) => {
        try {
          const url = new URL(value);
          const localHttp = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
          return (
            (url.protocol === "https:" || localHttp) &&
            !url.username &&
            !url.password &&
            !url.search &&
            !url.hash &&
            url.pathname === "/"
          );
        } catch {
          return false;
        }
      }, "RCS_S3_ENDPOINT must be an HTTPS origin (loopback HTTP is allowed for development)")
      .optional(),
  ),
  RCS_S3_ACCESS_KEY_ID: z.preprocess((value) => (value === "" ? undefined : value), z.string().min(1).optional()),
  RCS_S3_SECRET_ACCESS_KEY: z.preprocess((value) => (value === "" ? undefined : value), z.string().min(1).optional()),
  RCS_S3_REGION: z.preprocess((value) => (value === "" ? undefined : value), z.string().min(1).optional()),
});

const validatedEnvSchema = envSchema.superRefine((env, context) => {
  const keys = ["RCS_S3_ENDPOINT", "RCS_S3_ACCESS_KEY_ID", "RCS_S3_SECRET_ACCESS_KEY", "RCS_S3_REGION"] as const;
  if (!keys.some((key) => env[key] !== undefined)) return;
  for (const key of keys) {
    if (env[key] === undefined)
      context.addIssue({
        code: "custom",
        path: [key],
        message: "All RCS_S3_* connection fields must be configured together",
      });
  }
});

export type Env = z.infer<typeof envSchema>;

/** 校验 process.env，成功返回类型安全的环境变量对象，失败则抛异常（测试）或退出进程（生产） */
export function parseEnv(input: unknown = process.env): Env {
  return validatedEnvSchema.parse(input);
}

/** 校验环境变量并保留现有生产进程退出语义。 */
export function validateEnv(): Env {
  const result = validatedEnvSchema.safeParse(process.env);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    const message = `[RCS] Environment variable validation failed:\n${issues.join("\n")}`;
    if (process.env.NODE_ENV === "test" || (typeof Bun !== "undefined" && !!Bun.env.BUN_TEST)) {
      throw new Error(message);
    }
    console.error(message);
    process.exit(1);
  }
  return result.data;
}

/**
 * 查找仍被设置但已被新变量取代的废弃环境变量。
 *
 * 仅硬编码维护一条映射（RCS_DEFAULT_MACHINE_TYPE → RCS_DEFAULT_ENGINE_TYPE）：
 * 不做通用扫描——代码无法区分"历史上存在过的变量"与"用户拼写错误的变量"，
 * 通用扫描会产生大量误报。新增废弃变量时必须在此显式登记。
 * 该函数为纯函数，由 index.ts 启动时调用输出告警；不放 validateEnv 内是因为
 * validateEnv 被测试直接调用，告警日志会污染测试输出。
 */
export function findDeprecatedEnvVars(): Array<{ name: string; replacement: string }> {
  const DEPRECATED_ENV_MAP = [{ name: "RCS_DEFAULT_MACHINE_TYPE", replacement: "RCS_DEFAULT_ENGINE_TYPE" }] as const;
  return DEPRECATED_ENV_MAP.filter(({ name }) => process.env[name] !== undefined);
}
