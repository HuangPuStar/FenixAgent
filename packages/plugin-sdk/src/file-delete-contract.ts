/** Maximum submitted paths per batch and distinct targets retained per delete operation ID. */
export const MAX_BATCH_DELETE_PATHS = 256;

/** File readers and conditional writes must derive the same metadata ETag. */
export function computeReadFingerprint(size: number, mtimeMs?: number): string {
  return mtimeMs !== undefined && mtimeMs > 0 ? `"${size}-${mtimeMs}"` : `"${size}"`;
}

/** Compare an If-Match value once stat has established that the target exists. */
export function matchesFileVersion(ifMatch: string, etag: string): boolean {
  const normalize = (value: string) => value.trim().replace(/^W\//, "").replace(/^"|"$/g, "");
  return ifMatch.trim() === "*" || normalize(ifMatch) === normalize(etag);
}

/** Ordered per-target outcomes sent by the machine after a batch delete. */
export const DELETE_TARGET_OUTCOMES = [
  "deleted",
  "version_conflict",
  "validation_error",
  "not_found",
  "file_service_unavailable",
] as const;
export type DeleteTargetOutcome = (typeof DELETE_TARGET_OUTCOMES)[number];
