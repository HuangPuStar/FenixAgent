import { useInsertionEffect, useMemo, useSyncExternalStore } from "react";
import type { ChatTimelineTurn, TimelineFileAuthorizer } from "../../shell/chat-interface-types";
import type { TimelineFileCandidate } from "./timeline-projection";

interface Grant extends TimelineFileCandidate {
  fileId: string;
}

const NO_GRANTS: readonly Grant[] = [];
const MAX_PROBES = 4;
const PROBE_TIMEOUT_MS = 5_000;
const candidateId = ({ turnKey, path }: TimelineFileCandidate) => JSON.stringify([turnKey, path]);

/** A deadline denies authorization even if the host ignores cancellation and returns true later. */
export async function verifyTimelineFile(
  authorize: TimelineFileAuthorizer,
  environmentId: string,
  path: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, PROBE_TIMEOUT_MS);
  signal.addEventListener("abort", abort, { once: true });
  const cancelled = new Promise<false>((resolve) => {
    controller.signal.addEventListener("abort", () => resolve(false), { once: true });
  });
  try {
    const proof = Promise.resolve(authorize(environmentId, path, controller.signal));
    return (await Promise.race([proof, cancelled])) === true && !controller.signal.aborted;
  } catch {
    if (!controller.signal.aborted) console.warn("Chat timeline file: authorization-probe-failed");
    return false;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

interface Probe {
  candidate: TimelineFileCandidate;
  controller?: AbortController;
  settled?: boolean;
  grant?: Grant;
}

function createFileWindow(environmentId?: string, authorize?: TimelineFileAuthorizer) {
  let probes = new Map<string, Probe>();
  const cancelled = new Set<AbortController>();
  const listeners = new Set<() => void>();
  let snapshot = NO_GRANTS;
  let running = 0;
  const publish = () => {
    const next = [...probes.values()].flatMap((probe) => (probe.grant ? [probe.grant] : []));
    if (snapshot.length === next.length && snapshot.every((grant, index) => grant === next[index])) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  function pump() {
    for (const controller of cancelled) controller.abort();
    cancelled.clear();
    publish();
    if (!authorize || !environmentId || running >= MAX_PROBES) return;
    for (const [key, probe] of probes) {
      if (running >= MAX_PROBES) break;
      if (probe.controller || probe.settled) continue;
      const controller = new AbortController();
      probe.controller = controller;
      running++;
      void verifyTimelineFile(authorize, environmentId, probe.candidate.path, controller.signal).then((allowed) => {
        running--;
        probe.controller = undefined;
        probe.settled = true;
        if (allowed && probes.get(key) === probe) probe.grant = { ...probe.candidate, fileId: crypto.randomUUID() };
        pump();
      });
    }
  }
  return {
    replace(candidates: readonly TimelineFileCandidate[]) {
      const next = new Map<string, Probe>();
      for (const candidate of candidates) {
        const key = candidateId(candidate);
        next.set(key, probes.get(key) ?? next.get(key) ?? { candidate });
      }
      for (const [key, probe] of probes) {
        if (!next.has(key) && probe.controller) cancelled.add(probe.controller);
      }
      // Revoke before any layout cleanup can invoke an old action; abort/listeners run after commit.
      probes = next;
    },
    pump,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => snapshot,
    isCurrent: (grant: Grant) => probes.get(candidateId(grant))?.grant === grant,
    revoke(grant: Grant) {
      const probe = probes.get(candidateId(grant));
      if (probe?.grant !== grant) return;
      probe.grant = undefined;
      publish();
    },
  };
}

/** Keep grants per candidate within one authorization scope and publish each independent proof. */
export function useTimelineFiles(
  scope: string,
  candidates: readonly TimelineFileCandidate[],
  environmentId?: string,
  authorize?: TimelineFileAuthorizer,
) {
  const candidateKey = JSON.stringify(candidates);
  const items = useMemo(() => JSON.parse(candidateKey) as TimelineFileCandidate[], [candidateKey]);
  const authority = useMemo(() => ({ scope, environmentId, authorize }), [scope, environmentId, authorize]);
  const window = useMemo(() => createFileWindow(authority.environmentId, authority.authorize), [authority]);
  useInsertionEffect(
    () => () => {
      window.replace([]);
      queueMicrotask(window.pump);
    },
    [window],
  );
  useInsertionEffect(() => {
    window.replace(items);
    queueMicrotask(window.pump);
  }, [window, items]);
  const snapshot = useSyncExternalStore(window.subscribe, window.snapshot, () => NO_GRANTS);
  const grants = useMemo(() => {
    if (!snapshot.length) return NO_GRANTS;
    const current = new Set(items.map(candidateId));
    return snapshot.filter((grant) => current.has(candidateId(grant)) && window.isCurrent(grant));
  }, [items, snapshot, window]);
  return { grants, isCurrent: window.isCurrent, revoke: window.revoke };
}

/** Drop locators before data crosses into the renderer. */
export function withTimelineFiles(
  turns: readonly ChatTimelineTurn[],
  grants: readonly Grant[],
): readonly ChatTimelineTurn[] {
  if (!grants.length) return turns;
  return Object.freeze(
    turns.map((turn) => {
      const files = grants.filter((grant) => grant.turnKey === turn.turnKey);
      if (!files.length) return turn;
      return Object.freeze({
        ...turn,
        changedFiles: Object.freeze(
          files.map(({ fileId, path }) => Object.freeze({ fileId, label: path.split("/").at(-1)! })),
        ),
      });
    }),
  );
}
