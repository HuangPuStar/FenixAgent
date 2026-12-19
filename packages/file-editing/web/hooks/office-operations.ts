import {
  EDITING_DEFAULTS,
  type EditingClient,
  EditingError,
  type FileReference,
  type OfficeSession,
  type OfficeSessionStatus,
} from "../../contracts";
import { editingError, isExpiredOfficeBuffer } from "./editing-errors";
import type { EditingStore } from "./editing-store";
import type { EditingBuffer } from "./types";

interface SaveAttempt {
  opId: string;
  generation: number;
  sent?: boolean;
  saveId?: string;
  queuedGeneration?: number;
}
const attempts = new WeakMap<EditingStore, Map<string, SaveAttempt>>();
function pending(store: EditingStore) {
  let result = attempts.get(store);
  if (!result) {
    result = new Map();
    attempts.set(store, result);
  }
  return result;
}
function delay(signal: AbortSignal, interval: number = EDITING_DEFAULTS.pollIntervalMs): Promise<void> {
  return new Promise((resolve, reject) => {
    const aborted = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", aborted);
      resolve();
    }, interval);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
  });
}
/** Wait briefly for OnlyOffice's final close callback to release an existing file claim. */
export async function openOfficeSession(
  client: Pick<EditingClient, "openOffice">,
  file: FileReference,
  signal: AbortSignal,
): Promise<OfficeSession> {
  const deadline = Date.now() + 10000;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await client.openOffice(file, signal);
    } catch (error) {
      if (!(error instanceof EditingError) || error.code !== "busy" || attempt >= 10 || Date.now() >= deadline)
        throw error;
      await delay(signal, Math.min(1000, deadline - Date.now()));
    }
  }
}
function statusFailure(status: OfficeSessionStatus): EditingError | null {
  if (status.conflict || status.state === "conflict")
    return new EditingError("conflict", status.error?.message ?? "conflict");
  if (status.state === "save-failed")
    return new EditingError(status.error?.code ?? "unavailable", status.error?.message ?? "saveFailed");
  if (status.state === "expired" || status.state === "closed") return new EditingError("expired", "sessionExpired");
  return null;
}
/** Repeated close requests must not abort an earlier request for the same editor. */
export async function closeOfficeBuffer(
  store: EditingStore,
  path: string,
  revoke: boolean,
  closures: Map<string, Promise<boolean>>,
): Promise<boolean> {
  const closing = closures.get(path) ?? finishOfficeGuard(store, path, revoke ? "refresh" : "close");
  closures.set(path, closing);
  try {
    return await closing;
  } catch (error) {
    if (closures.get(path) !== closing) return false;
    const failure = editingError(error);
    if (failure.code === "expired" || failure.code === "not-found") return true;
    store.patch(path, { error: failure });
    return false;
  } finally {
    if (closures.get(path) === closing) closures.delete(path);
  }
}

/** Replacing the iframe is safe only after the old session has lost write access. */
export async function discardOfficeForReload(store: EditingStore, path: string, id: string): Promise<boolean> {
  const request = store.request(path);
  store.patch(path, { loading: true, error: null });
  try {
    await store.client.discardOffice(id, request.signal);
    if (!request.valid()) return false;
    pending(store).delete(id);
    store.patch(path, { session: undefined, dirty: false, saveFailed: false });
    return true;
  } catch (error) {
    if (request.valid()) store.patch(path, { loading: false, error: editingError(error) });
    return false;
  }
}

/** Refresh must still allow late provider edits to be saved before irreversible revocation. */
export async function finishOfficeGuard(
  store: EditingStore,
  path: string,
  action: "close" | "refresh" | "discard",
): Promise<boolean> {
  const session = store.buffer(path)?.session;
  if (!session) return true;
  const request = store.request(path);
  store.patch(path, { closing: true });
  try {
    if (action !== "discard" && !isExpiredOfficeBuffer(store.buffer(path))) {
      await store.client.closeOffice(session.id, request.signal);
      if (!request.valid()) return false;
      if (store.buffer(path)?.dirty) return true;
    }
    if (action === "refresh") {
      // Retire the clean iframe before revocation so it cannot publish edits against a revoked session.
      store.patch(path, { session: undefined, loading: true });
      await delay(request.signal, 0);
      if (!request.valid()) return false;
    }
    if (action !== "close") await store.client.discardOffice(session.id, request.signal);
    return request.valid();
  } catch (error) {
    if (!request.valid()) return false;
    if (action === "refresh") store.patch(path, { session, loading: false });
    if (action === "discard") store.releaseCancelledOfficeSave(path);
    throw error;
  } finally {
    if (request.valid()) store.patch(path, { closing: false });
  }
}
/** Coalesce repeated clicks, but remember a second explicit save made after more edits. */
export function queueOfficeSave(store: EditingStore, buffer: EditingBuffer) {
  const attempt = buffer.session && pending(store).get(buffer.session.id);
  if (attempt && buffer.generation !== attempt.generation) attempt.queuedGeneration = buffer.generation;
}

// A lost command response can leave an earlier generation running on the server.
async function waitForPriorSave(store: EditingStore, id: string, signal: AbortSignal) {
  const deadline = Date.now() + EDITING_DEFAULTS.timeoutMs;
  while (!signal.aborted) {
    const status = await store.client.getSession(id, signal);
    if (status.state !== "saving") {
      const failure = statusFailure(status);
      if (failure && status.state !== "save-failed") throw failure;
      return;
    }
    if (Date.now() >= deadline) throw new EditingError("unavailable", "saveTimedOut");
    await delay(signal);
  }
}

function acknowledgeSave(store: EditingStore, path: string, session: OfficeSession, status: OfficeSessionStatus) {
  const attempt = pending(store).get(session.id);
  pending(store).delete(session.id);
  const generation = store.buffer(path)?.generation;
  const queued = generation !== undefined && generation === attempt?.queuedGeneration;
  store.patch(path, {
    session: { ...session, ...status },
    version: status.version,
    dirty: !attempt?.saveId || status.saveId !== attempt.saveId || generation !== attempt.generation,
    saving: queued,
    saveFailed: false,
    conflict: false,
    savedAt: status.lastSavedAt ?? undefined,
  });
  store.onSaved?.({ path, version: status.version });
  if (!queued) return true;
  const current = store.buffer(path);
  if (current?.session?.id !== session.id) return false;
  if (current.generation === generation) return saveOfficeBuffer(store, path);
  store.patch(path, { saving: false });
  return false;
}

/** Waits for a matching committed save receipt; command acceptance alone never clears dirty. */
export async function saveOfficeBuffer(store: EditingStore, path: string): Promise<boolean> {
  const buffer = store.buffer(path);
  if (!buffer?.session) return false;
  const session = buffer.session;
  const request = store.request(path);
  const previous = pending(store).get(session.id);
  const attempt: SaveAttempt =
    previous?.generation === buffer.generation
      ? previous
      : { opId: crypto.randomUUID(), generation: buffer.generation };
  delete attempt.queuedGeneration;
  pending(store).set(session.id, attempt);
  store.patch(path, { saving: true, error: null, saveFailed: false });
  try {
    if (previous?.sent && previous !== attempt) {
      await waitForPriorSave(store, session.id, request.signal);
      if (!request.valid()) return false;
    }
    await store.prepareOfficeSave(path, request.signal);
    if (!request.valid()) return false;
    // The provider materializes its current cache. Don't submit a newer, unrequested generation.
    const current = store.buffer(path)?.generation;
    if (current !== attempt.generation) {
      if (current !== undefined && current === attempt.queuedGeneration) return saveOfficeBuffer(store, path);
      store.patch(path, { saving: false });
      return false;
    }
    attempt.sent = true;
    const { saveId } = await store.client.saveOffice(session.id, attempt.opId, request.signal);
    if (!request.valid()) return false;
    attempt.saveId = saveId;
    const deadline = Date.now() + EDITING_DEFAULTS.timeoutMs;
    while (request.valid()) {
      const status = await store.client.getSession(session.id, request.signal);
      if (!request.valid()) return false;
      const failure = statusFailure(status);
      if (failure) {
        store.patch(path, { session: { ...session, ...status }, conflict: status.conflict });
        throw failure;
      }
      if (
        status.saveId === saveId &&
        (status.state === "editing" || status.state === "closing") &&
        status.lastSavedAt !== null
      )
        return acknowledgeSave(store, path, session, status);
      if (Date.now() >= deadline) throw new EditingError("unavailable", "saveTimedOut");
      await delay(request.signal);
    }
  } catch (error) {
    if (request.valid()) {
      const failure = editingError(error);
      if (!attempt.sent && previous?.sent) pending(store).set(session.id, previous);
      store.patch(path, { saving: false, saveFailed: true, error: failure, conflict: failure.code === "conflict" });
    }
  }
  return false;
}
/** Updates lifecycle feedback without destroying an expired editor or acknowledging cached content. */
export async function refreshOfficeBuffer(store: EditingStore, path: string): Promise<void> {
  const buffer = store.buffer(path);
  if (!buffer?.session || buffer.saving || buffer.loading || buffer.closing) return;
  const request = store.request(path);
  try {
    const status = await store.client.getSession(buffer.session.id, request.signal);
    if (!request.valid()) return;
    store.patch(path, {
      session: { ...buffer.session, ...status },
      conflict: status.conflict,
      error: statusFailure(status) ?? (buffer.saveFailed ? buffer.error : null),
    });
  } catch (error) {
    if (request.valid()) store.patch(path, { error: editingError(error) });
  }
}

/** An overwrite commits only the conflicted attempt. Later edits remain dirty. */
export async function overwriteOfficeBuffer(store: EditingStore, path: string): Promise<boolean> {
  const session = store.buffer(path)?.session;
  if (!session) return false;
  const request = store.request(path);
  const attempt = pending(store).get(session.id);
  if (attempt) delete attempt.queuedGeneration;
  store.patch(path, { saving: true, error: null });
  try {
    const status = await store.client.overwriteOffice(session.id, request.signal);
    if (!request.valid()) return false;
    if ((status.state !== "editing" && status.state !== "closing") || status.conflict || status.lastSavedAt === null)
      throw new EditingError(status.error?.code ?? "unavailable", status.error?.message ?? "saveFailed");
    // A lost POST leaves no saveId. Only the committed result's operation can supply that missing link.
    if (attempt?.sent && attempt.opId === status.saveOpId) attempt.saveId ??= status.saveId;
    return acknowledgeSave(store, path, session, status);
  } catch (error) {
    if (request.valid()) store.patch(path, { saving: false, error: editingError(error) });
    return false;
  }
}
