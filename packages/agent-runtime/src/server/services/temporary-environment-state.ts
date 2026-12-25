import { createLogger } from "@fenix/logger";
import { sanitizeLogText, sanitizeLogValue } from "@fenix/logger/sanitize";
import { getAgentRuntimeConfig } from "../config";
import {
  environmentRepo,
  listExpiredUnreclaimedTemporaryEnvironments,
  listUnexpiredTemporaryEnvironmentExpiries,
  markTemporaryEnvironmentReclaimed,
} from "../repositories/environment";
import { TemporaryEnvironmentLifecycle } from "./temporary-environment-lifecycle";

const logger = createLogger("temporary-environment");

/** 保留失败与实例的对应关系，供两种到期回收入口记录诊断。 */
export class TemporaryEnvironmentStopError extends AggregateError {
  constructor(readonly failures: readonly { instanceId: string; error: unknown }[]) {
    super(
      failures.map(({ error }) => error),
      "Temporary environment stop failed",
    );
  }
}

type StopDiagnostic = { type?: string; message?: string; code?: string; stack?: string };

function inspectStopError(error: unknown): {
  diagnostic?: StopDiagnostic;
  causes?: readonly unknown[];
  causesTruncated?: boolean;
} {
  try {
    if (error instanceof Error) {
      // 复用统一日志器对驱动异常、错误码和自由文本的裁决，再约束回收日志体积。
      const safe = sanitizeLogValue(error) as StopDiagnostic;
      return {
        diagnostic: {
          type: safe.type ? sanitizeLogText(safe.type, 64) : undefined,
          message: safe.message ? sanitizeLogText(safe.message, 200) : undefined,
          code: safe.code,
          stack: safe.stack ? sanitizeLogText(safe.stack, 600) : undefined,
        },
        causes: error instanceof AggregateError ? [error.cause, ...error.errors.slice(0, 32)] : [error.cause],
        causesTruncated: error instanceof AggregateError && error.errors.length > 32,
      };
    }
    if (typeof error === "string") return { diagnostic: { message: sanitizeLogText(error, 200) } };
    if (typeof error !== "object" || error === null) return {};
    const message: unknown = Object.getOwnPropertyDescriptor(error, "message")?.value;
    const code: unknown = Object.getOwnPropertyDescriptor(error, "code")?.value;
    const safeMessage =
      "query" in error || "params" in error
        ? "Database operation failed"
        : typeof message === "string"
          ? sanitizeLogText(message, 200)
          : undefined;
    const safeCode = typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : undefined;
    return safeMessage !== undefined || safeCode !== undefined
      ? { diagnostic: { message: safeMessage, code: safeCode } }
      : {};
  } catch {
    // 拒绝值可能是撤销的 Proxy，诊断读取失败不能阻断其他实例的回收日志。
    return { diagnostic: { message: "Stop failure details unavailable" } };
  }
}

function boundedStopDiagnostics(reason: unknown): {
  err: StopDiagnostic;
  causes?: StopDiagnostic[];
  causesTruncated?: boolean;
} {
  const { diagnostic, causes, causesTruncated } = inspectStopError(reason);
  const err = diagnostic ?? { message: "Unknown stop failure" };
  const seen = new Set<unknown>([reason]);
  const pending = [...(causes ?? [])].reverse();
  const details: StopDiagnostic[] = [];
  let truncated = causesTruncated ?? false;
  // 先记录当前分支的底层错误，避免较长的兄弟分支先用完预算。
  while (pending.length > 0) {
    const cause = pending.pop();
    if (seen.has(cause)) continue;
    seen.add(cause);
    const next = inspectStopError(cause);
    if (!next.diagnostic) continue;
    if (details.length === 32) {
      truncated = true;
      break;
    }
    details.push(next.diagnostic);
    if (next.causesTruncated) truncated = true;
    if (next.causes) pending.push(...[...next.causes].reverse());
  }
  // 先为所有已收集的错误码预留空间，再按顺序补消息和堆栈。
  const maxBytes = 5_000;
  const bytes = (value: StopDiagnostic | undefined) => (value ? Buffer.byteLength(JSON.stringify(value)) + 1 : 0);
  const compact = details.map(({ code }) => (code ? { code } : undefined));
  let used = bytes(err) + compact.reduce((total, cause) => total + bytes(cause), 0);
  if (used > maxBytes) {
    used -= bytes(err);
    delete err.stack;
    used += bytes(err);
  }
  const bounded = details.flatMap((detail, index) => {
    const fallback = compact[index];
    const stackless = { ...detail, stack: undefined };
    for (const candidate of [detail, stackless]) {
      const nextUsed = used + bytes(candidate) - bytes(fallback);
      if (nextUsed > maxBytes) continue;
      used = nextUsed;
      if (candidate !== detail) truncated = true;
      return [candidate];
    }
    truncated = true;
    return fallback ? [fallback] : [];
  });
  return { err, causes: bounded.length ? bounded : undefined, causesTruncated: truncated || undefined };
}

function logReclamationFailure(message: string, environmentId: string, error: unknown): void {
  if (!(error instanceof TemporaryEnvironmentStopError)) {
    logger.error(message, error, { environmentId });
    return;
  }

  // 每个实例单独记录，避免日志器的数组长度限制吞掉后续失败。
  for (const { instanceId, error: reason } of error.failures) {
    logger.error(message, {
      environmentId,
      instanceId,
      ...boundedStopDiagnostics(reason),
    });
  }
}

let stopEnvironment: ((id: string) => Promise<void>) | undefined;
/** Runtime 装配严格停止回调；TTL 不复用 idle 的可回收判据。 */
export function bindTemporaryEnvironmentStop(stop: (id: string) => Promise<void>): void {
  stopEnvironment = stop;
}
/** 全进程共用环境期限协调器，持久记录每次从 owner 仓储重读。 */
export const temporaryEnvironmentLifecycle = new TemporaryEnvironmentLifecycle({
  read: (id) => environmentRepo.getById(id),
  writeExpiry: async (id, expiresAt) => {
    if (!(await environmentRepo.update(id, { expiresAt, expiryReclaimedAt: null })))
      throw new Error("Environment disappeared during renewal");
    scheduleTemporaryEnvironmentExpiry(id, expiresAt);
  },
  markReclaimed: markTemporaryEnvironmentReclaimed,
  stop: async (id) => {
    if (!stopEnvironment) throw new Error("Temporary environment stop is not bound");
    await stopEnvironment(id);
  },
});
interface ExpiryWakeup {
  timer?: ReturnType<typeof setTimeout>;
}
const wakeups = new Map<string, ExpiryWakeup>();
const RECOVERY_INTERVAL_MS = 10 * 60 * 1_000;
const RECOVERY_BATCH_SIZE = 100;
let sweep: ReturnType<typeof setTimeout> | undefined;
let maintenanceActive = false;
let maintenanceGeneration = 0;
let recovery: Promise<void> | undefined;
let recoveryGeneration = 0;

/** 部署上限只读入口，供 AgentConfig owner 的写入校验使用。 */
export function getTemporaryEnvironmentMaxTtl(): number {
  return getAgentRuntimeConfig().tempEnvMaxTtlSeconds ?? 86400;
}
/** 处理后移除成功期限；只保留当前进程尚未确认停止的补偿项。 */
async function expireScheduled(id: string, wakeup: ExpiryWakeup): Promise<void> {
  if (wakeups.get(id) !== wakeup) return;
  try {
    const futureExpiry = await temporaryEnvironmentLifecycle.expire(id);
    if (wakeups.get(id) === wakeup) {
      if (futureExpiry) scheduleTemporaryEnvironmentExpiry(id, futureExpiry);
      else {
        wakeups.delete(id);
      }
    }
  } catch (error) {
    if (wakeups.get(id) === wakeup) wakeups.delete(id);
    logReclamationFailure("Temporary environment stop failed; durable sweep will retry", id, error);
  }
}
/** 只保存活动期限的唤醒句柄；续期替换旧回调，停止前仍由 lifecycle 重读 DB。 */
export function scheduleTemporaryEnvironmentExpiry(id: string, expiresAt: Date): void {
  const old = wakeups.get(id);
  if (old?.timer) clearTimeout(old.timer);
  const wakeup: ExpiryWakeup = {};
  wakeups.set(id, wakeup);
  wakeup.timer = setTimeout(
    () => {
      wakeup.timer = undefined;
      void expireScheduled(id, wakeup);
    },
    Math.max(0, Math.min(2_147_483_647, expiresAt.getTime() - Date.now())),
  );
  wakeup.timer.unref();
}
/** 补扫持久待办；单轮固定截止时间并按 ID 翻页，不因某项持续失败而饿死后续环境。 */
export function recoverExpiredTemporaryEnvironments(): Promise<void> {
  const generation = maintenanceGeneration;
  if (recovery && recoveryGeneration === generation) return recovery;
  recoveryGeneration = generation;
  const work = async () => {
    const before = new Date();
    let afterId: string | undefined;
    while (maintenanceActive && maintenanceGeneration === generation) {
      const batch = await listExpiredUnreclaimedTemporaryEnvironments(before, afterId, RECOVERY_BATCH_SIZE);
      for (const { id } of batch) {
        if (!maintenanceActive || maintenanceGeneration !== generation) return;
        try {
          const expiry = await temporaryEnvironmentLifecycle.expire(id);
          if (!maintenanceActive || maintenanceGeneration !== generation) return;
          if (expiry) scheduleTemporaryEnvironmentExpiry(id, expiry);
        } catch (error) {
          logReclamationFailure("Temporary environment reclamation remains pending", id, error);
        }
      }
      if (batch.length < RECOVERY_BATCH_SIZE) return;
      afterId = batch[batch.length - 1].id;
    }
  };
  const pending = work().finally(() => {
    if (recovery === pending) recovery = undefined;
  });
  recovery = pending;
  return pending;
}

async function runSweep(generation: number): Promise<void> {
  try {
    await recoverExpiredTemporaryEnvironments();
  } catch (error) {
    logger.error("Temporary environment durable recovery query failed", error);
  }
  if (maintenanceActive && maintenanceGeneration === generation) {
    sweep = setTimeout(() => void runSweep(generation), RECOVERY_INTERVAL_MS);
    sweep.unref();
  }
}
/** 入口开放前按原期限恢复到期任务；Runtime 恢复仍沿用现有节点生命周期。 */
export async function startTemporaryEnvironmentMaintenance(): Promise<void> {
  maintenanceActive = true;
  const generation = ++maintenanceGeneration;
  const environments = await listUnexpiredTemporaryEnvironmentExpiries();
  if (!maintenanceActive || maintenanceGeneration !== generation) return;
  for (const environment of environments) scheduleTemporaryEnvironmentExpiry(environment.id, environment.expiresAt);
  await runSweep(generation);
}
/** 关闭后台句柄；Runtime drain 由原生命周期负责。 */
export function stopTemporaryEnvironmentMaintenance(): void {
  maintenanceActive = false;
  maintenanceGeneration++;
  if (sweep) clearTimeout(sweep);
  for (const wakeup of wakeups.values()) if (wakeup.timer) clearTimeout(wakeup.timer);
  wakeups.clear();
}
