#!/usr/bin/env node
/**
 * ACP Runtime 节点启动入口 — 可通过 `bun build` 打包为独立 JS 文件。
 *
 * 用法:
 *   acp-runtime <agent-command> [agent-args...]
 *
 * 必填环境变量:
 *   RCS_URL             WS base URL，如 ws://localhost:3000 或 wss://rcs.example.com
 *   RCS_SECRET          client 端鉴权 secret
 *   RCS_TENANT_ID       用于远程注册机器的组织 ID（可选，不设置则机器对所有组织可见）
 *
 * 可选环境变量:
 *   RCS_USER_ID         用户 ID (可选)
 *   RCS_LABELS          节点标签，逗号分隔 (默认 remote-runtime)
 *   RCS_MACHINE_NAME    机器显示名称 (可选，不传则使用 hostname)
 *   ACP_FILE_TRANSFER_MAX_SIZE_MB  S3 单文件搬运硬上限，MiB 正整数（默认 1024）
 *   ACP_FILE_TRANSFER_TIMEOUT_SECONDS  S3 单次搬运总预算，秒正整数（默认 600）
 *   AGENT_TYPE          Agent 类型: peri (默认)、opencode、ccb、claude-code
 *                       必须与实际启动的 agent 命令匹配，否则 RCS 无法管理生命周期
 *   SUPPORTED_ENGINE_TYPES  该 machine 支持的引擎列表，JSON 格式
 *                            默认: '[{"type":"opencode"},{"type":"ccb"},{"type":"claude-code"},{"type":"peri"}]'
 *   RCS_CCB_COMMAND      ccb 槽位的引擎命令（可选，覆盖 argv 的 <agent-command>）
 *   RCS_CCB_ARGS         ccb 槽位的引擎参数，空格分隔（可选，覆盖 argv 的 [agent-args...]）
 *
 * `RCS_CCB_*` 是 daemon / 容器侧部署配置（宿主 env schema 不声明它们，宿主进程内无消费者）：
 * 沙箱镜像借此把 ccb 槽位指向伪装 wrapper，例如 `RCS_CCB_COMMAND=node` +
 * `RCS_CCB_ARGS=/usr/local/bin/dsh-acp-wrapper.js`。这里读一次，经 `ServerConfig` 注入 ccb handler，
 * 插件包内不再直读环境变量。
 *
 * 工作区路径: workspace 根目录为启动目录 (cwd)，实例路径自动按
 *   {cwd}/{organizationId}/{userId}/{environmentId} 计算。
 */

import { startServer } from "acp-link";

// ── 配置 ──
const RCS_URL = process.env.RCS_URL;
const RCS_SECRET = process.env.RCS_SECRET;
const TENANT_ID = process.env.RCS_TENANT_ID;
const USER_ID = process.env.RCS_USER_ID || "";
const LABELS = process.env.RCS_LABELS || "remote-runtime";
const MACHINE_NAME = process.env.RCS_MACHINE_NAME || "";
const MACHINE_ID = process.env.RCS_MACHINE_ID;
const AGENT_TYPE = (process.env.AGENT_TYPE || "peri") as "opencode" | "ccb" | "claude-code" | "peri";
const SUPPORTED_ENGINE_TYPES = process.env.SUPPORTED_ENGINE_TYPES
  ? (JSON.parse(process.env.SUPPORTED_ENGINE_TYPES) as { type: string; cliPath?: string }[])
  : [{ type: "opencode" }, { type: "ccb" }, { type: "claude-code" }, { type: "peri" }];
// ──────────

const args = process.argv.slice(2);

if (args.length === 0) {
  console.log("启动 ACP Runtime 节点 — 连接到 RCS 主服务器");
  console.log("");
  console.log("用法: acp-runtime <agent-command> [agent-args...]");
  console.log("");
  console.log("示例:");
  console.log("  RCS_URL=ws://localhost:3000 RCS_SECRET=xxx acp-runtime peri acp");
  console.log("  AGENT_TYPE=ccb RCS_URL=wss://rcs.example.com RCS_SECRET=xxx \\");
  console.log("    acp-runtime npx @anthropic-ai/claude-code --acp");
  console.log("");
  console.log("必填环境变量:");
  console.log("  RCS_URL             WS base URL，如 ws://localhost:3000 或 wss://rcs.example.com");
  console.log("  RCS_SECRET          client 端鉴权 secret");
  console.log("  RCS_MACHINE_ID      管理面预创建的 Machine ID");
  console.log("");
  console.log("可选环境变量:");
  console.log("  RCS_TENANT_ID       用于远程注册机器的组织 ID（不设置则机器对所有组织可见）");
  console.log("  RCS_USER_ID         用户 ID (可选)");
  console.log("  RCS_LABELS          节点标签，逗号分隔 (默认 remote-runtime)");
  console.log("  RCS_MACHINE_NAME    机器显示名称 (默认 hostname)");
  console.log("  ACP_FILE_TRANSFER_MAX_SIZE_MB  S3 单文件搬运硬上限，MiB 正整数 (默认 1024)");
  console.log("  ACP_FILE_TRANSFER_TIMEOUT_SECONDS  S3 单次搬运总预算，秒正整数 (默认 600)");
  console.log("                     两项限制仅在启动时读取，修改后须重启；空值或非法值会终止启动");
  console.log("  AGENT_TYPE          Agent 类型: peri (默认)、opencode、ccb、claude-code");
  console.log("                     必须与实际 agent 命令匹配，否则 RCS 无法管理生命周期");
  console.log("  SUPPORTED_ENGINE_TYPES  支持的引擎列表 JSON，默认全部四种");
  console.log("  RCS_CCB_COMMAND     ccb 槽位的引擎命令（可选，覆盖 argv；仅 AGENT_TYPE=ccb 生效）");
  console.log("  RCS_CCB_ARGS        ccb 槽位的引擎参数，空格分隔（可选）");
  process.exit(1);
}

// ── 必填环境变量校验 ──
const missing: string[] = [];
if (!RCS_URL) missing.push("RCS_URL");
if (!RCS_SECRET) missing.push("RCS_SECRET");
if (!MACHINE_ID) missing.push("RCS_MACHINE_ID");
if (missing.length > 0) {
  console.error(`缺少必填环境变量: ${missing.join(", ")}`);
  console.error("");
  console.error("必填项:");
  console.error("  RCS_URL        WS base URL，如 ws://localhost:3000 或 wss://rcs.example.com");
  console.error("  RCS_SECRET     client 端鉴权 secret");
  console.error("  RCS_MACHINE_ID 管理面预创建的 Machine ID");
  process.exit(1);
}

// RCS_URL 已通过必填校验
const wsUrl = RCS_URL!;

// 健康检查：只验证服务可达，不依赖特定路径返回 2xx
const httpUrl = wsUrl.replace(/^ws:/, "http:").replace(/^wss:/, "https:");
try {
  const res = await fetch(httpUrl, { redirect: "manual" });
  // 任何 HTTP 响应（含 3xx/4xx）都说明服务在线，只有网络错误才视为不可达
  if (res.status === 0) throw new Error("no response");
} catch {
  console.error(`RCS (${wsUrl}) 未响应，请先启动 RCS`);
  process.exit(1);
}

const [command, ...agentArgs] = args;

// ccb 槽位的引擎命令与参数：部署键优先，未设置时回退 argv（与 opencode / peri 槽位同一语义，
// 使 `AGENT_TYPE=ccb acp-runtime <引擎命令> ...` 这种不带部署键的用法同样生效）。
const ccbCommand = process.env.RCS_CCB_COMMAND || command;
const ccbArgs = process.env.RCS_CCB_ARGS ? process.env.RCS_CCB_ARGS.split(/\s+/).filter(Boolean) : agentArgs;

console.log(`RCS 在线 (${wsUrl})`);
console.log(`启动 ACP Runtime 节点...`);
console.log(`  Agent:        ${command} ${agentArgs.join(" ")}`);
console.log(`  Agent Type:   ${AGENT_TYPE}`);
console.log(`  Workspace:    ${process.cwd()} (cwd)`);
console.log(`  Tenant:       ${TENANT_ID || "全局（所有组织可见）"}`);
console.log(`  Labels:       ${LABELS}`);
if (MACHINE_NAME) {
  console.log(`  Machine Name: ${MACHINE_NAME}`);
}
if (MACHINE_ID) {
  console.log(`  Machine ID:   ${MACHINE_ID}（客户端指定）`);
}
console.log("");

await startServer({
  port: 9315,
  host: "localhost",
  command: command!,
  args: agentArgs,
  ccbCommand,
  ccbArgs,
  cwd: process.cwd(),
  rcsUrl: wsUrl,
  rcsSecret: RCS_SECRET!,
  // `startServer` 的 `tenantId?: string` 只接受 undefined，缺省语义由 server.ts 的 `config.tenantId ?? null` 补齐。
  tenantId: TENANT_ID,
  userId: USER_ID,
  labels: LABELS.split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  agentType: AGENT_TYPE,
  supportedEngineTypes: SUPPORTED_ENGINE_TYPES,
  name: MACHINE_NAME || undefined,
  machineId: MACHINE_ID ?? undefined,
});
