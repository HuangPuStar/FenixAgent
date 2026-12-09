import { useEffect, useMemo, useState } from "react";
import type { ChatTimelineTurn, TimelineFileAuthorizer } from "../../shell/chat-interface-types";
import type { TimelineFileCandidate } from "./timeline-projection";

interface Grant extends TimelineFileCandidate {
  fileId: string;
}

const NO_GRANTS: readonly Grant[] = [];

/** Probe the same CE file-read endpoint that will check the eventual preview, without fetching file bytes. */
export async function verifyTimelineFile(
  authorize: TimelineFileAuthorizer,
  environmentId: string,
  path: string,
  signal: AbortSignal,
) {
  try {
    return (await authorize(environmentId, path, signal)) === true && !signal.aborted;
  } catch {
    if (!signal.aborted) console.warn("Chat timeline file: authorization-probe-failed");
    return false;
  }
}

/** Scope file IDs to a specific authorized window and bound concurrent reads. */
export function useTimelineFiles(
  scope: string,
  candidates: readonly TimelineFileCandidate[],
  environmentId?: string,
  authorize?: TimelineFileAuthorizer,
) {
  const candidateKey = JSON.stringify(candidates);
  const request = useMemo(
    () => ({ scope, environmentId, authorize, candidateKey }),
    [scope, environmentId, authorize, candidateKey],
  );
  const [resolved, setResolved] = useState<{ request: typeof request; grants: readonly Grant[] }>();
  useEffect(() => {
    if (!request.authorize || !request.environmentId || request.candidateKey === "[]") return;
    const authorizeFile = request.authorize;
    const id = request.environmentId;
    const controller = new AbortController();
    const items = JSON.parse(request.candidateKey) as TimelineFileCandidate[];
    void (async () => {
      const grants: Grant[] = [];
      for (const [index] of items.entries()) {
        if (index % 4 !== 0 || controller.signal.aborted) continue;
        const batch = items.slice(index, index + 4);
        const allowed = await Promise.all(
          batch.map(({ path }) => verifyTimelineFile(authorizeFile, id, path, controller.signal)),
        );
        for (const [batchIndex, item] of batch.entries()) {
          if (allowed[batchIndex]) grants.push({ turnKey: item.turnKey, path: item.path, fileId: crypto.randomUUID() });
        }
      }
      if (!controller.signal.aborted) setResolved({ request, grants });
    })();
    return () => controller.abort();
  }, [request]);
  return resolved?.request === request ? resolved.grants : NO_GRANTS;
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
