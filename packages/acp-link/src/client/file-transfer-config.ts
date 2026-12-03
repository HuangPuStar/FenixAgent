import { FILE_TRANSFER_MAX_BYTES, FILE_TRANSFER_TIMEOUT_MS } from "@fenix/plugin-sdk/file-transfer-contract";
import type { WorkspaceFileTransferLimits } from "@fenix/plugin-sdk/workspace-file-transfer";

const MIB_BYTES = 1_048_576;
const MAX_MIB = Math.floor(Number.MAX_SAFE_INTEGER / MIB_BYTES);
const MAX_TIMEOUT_SECONDS = Math.floor(2_147_483_647 / 1_000);

/** Validate deployment input without including its possibly sensitive value in diagnostics. */
function positiveInteger(value: string | undefined, name: string, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > maximum)
    throw new Error(`Invalid ${name}: expected a positive integer within the supported range`);
  return parsed;
}

/** Parse the daemon's immutable startup limits; callers own when the environment is captured. */
export function parseFileTransferLimits(
  env: Readonly<Record<string, string | undefined>>,
): WorkspaceFileTransferLimits {
  const maxSizeMiB = positiveInteger(
    env.ACP_FILE_TRANSFER_MAX_SIZE_MB,
    "ACP_FILE_TRANSFER_MAX_SIZE_MB",
    FILE_TRANSFER_MAX_BYTES / MIB_BYTES,
    MAX_MIB,
  );
  const timeoutSeconds = positiveInteger(
    env.ACP_FILE_TRANSFER_TIMEOUT_SECONDS,
    "ACP_FILE_TRANSFER_TIMEOUT_SECONDS",
    FILE_TRANSFER_TIMEOUT_MS / 1_000,
    MAX_TIMEOUT_SECONDS,
  );
  return Object.freeze({ maxBytes: maxSizeMiB * MIB_BYTES, timeoutMs: timeoutSeconds * 1_000 });
}
