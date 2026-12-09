import errorMessages from "../../../i18n/locales/en/uiComponents.json";
import { extractChangedFiles } from "../../lib/extract-changed-files";
import type { ChatTimelineTurn, ChatVisibleResult, TurnPresentation } from "../../shell/chat-interface-types";
import type { PublicErrorInfo, SessionStateSnapshot, StructuredMessage, ThreadEntry } from "../../types";
import { type VisibleFragment, visibleFragment } from "./timeline-visible-text";

type Identity = { turnId?: string | null; sourceEntryId?: string; type: string; id: string };

function entryIdentity(entry: ThreadEntry): Identity {
  if (entry.type === "tool_call") return { type: entry.type, id: entry.toolCall.id, turnId: entry.toolCall.turnId };
  return entry;
}

function identityKey(scope: string, entry: Identity): string {
  return JSON.stringify(
    entry.turnId
      ? [scope, "turn", entry.turnId]
      : entry.sourceEntryId
        ? [scope, "source", entry.sourceEntryId]
        : [scope, entry.type, entry.id],
  );
}

/** No adjacency, text, order index or segmented ID spelling establishes turn identity. */
export function timelineEntryKey(scope: string, entry: ThreadEntry): string {
  return identityKey(scope, entryIdentity(entry));
}

/** Public errors have a code and registered safe message, never exception/cause/detail fields. */
export function copyTimelineError(error?: PublicErrorInfo | null): PublicErrorInfo | undefined {
  if (!error || typeof error.type !== "string" || !/^err_[0-9a-f]{32}$/.test(error.id)) return;
  const [domain, reason] = error.type.split(".");
  const catalog: Record<string, Record<string, string>> = errorMessages.chat.components.publicError;
  const group = domain && Object.hasOwn(catalog, domain) ? catalog[domain] : undefined;
  const message = group && reason && Object.hasOwn(group, reason) ? group[reason] : undefined;
  if (message !== error.message) return;
  return Object.freeze({ type: error.type, id: error.id, message });
}

export interface TimelineFileCandidate {
  turnKey: string;
  path: string;
}

function fileCandidates(turnKey: string, entries: readonly ThreadEntry[]): TimelineFileCandidate[] {
  const tools = entries.flatMap((entry) =>
    entry.type === "tool_call" && entry.toolCall.status === "complete"
      ? [{ type: "tool_call" as const, toolCall: { ...entry.toolCall, subEntries: undefined } }]
      : [],
  );
  // Only a successful tool with a known turn provides attribution; paths are merely candidates for CE's auth probe.
  return extractChangedFiles(tools).flatMap(({ path }) => {
    const relative = path.replace(/^\.\//, "");
    return relative &&
      !/[\\%:]/.test(relative) &&
      !Array.from(relative).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) &&
      relative.split("/").every((part) => part && part !== "." && part !== "..")
      ? [{ turnKey, path: relative }]
      : [];
  });
}

function outcome(turnId: string | undefined, state: SessionStateSnapshot | undefined): TurnPresentation["outcome"] {
  // The legacy relay synthesizes turn_replay_* and completes it when the replay window closes;
  // that terminal does not prove historical execution success.
  if (
    !turnId ||
    turnId !== state?.activeTurnId ||
    turnId.startsWith("turn_replay_") ||
    state.replayState === "active" ||
    state.status === "replaying"
  )
    return "unknown";
  switch (state.activeTurnStatus) {
    case "completed":
    case "cancelled":
    case "interrupted":
    case "failed":
      return state.activeTurnStatus;
    case "accepting":
    case "running":
    case "awaiting_permission":
    case "cancelling":
      return "pending";
    default:
      return "unknown";
  }
}

interface TimelineProjectionInput {
  entries: readonly ThreadEntry[];
  scope: string;
  state?: SessionStateSnapshot;
  before?: StructuredMessage;
  after?: StructuredMessage;
  partialAfterTurnIds?: readonly string[];
  hasEarlier: boolean;
  hasLater: boolean;
  historyReady: boolean;
  resolveFiles: boolean;
}

/** Projects only the CE window; outside evidence is limited to the known cut boundary. */
export function projectTimeline({
  entries,
  scope,
  state,
  before,
  after,
  partialAfterTurnIds,
  hasEarlier,
  hasLater,
  historyReady,
  resolveFiles,
}: TimelineProjectionInput) {
  const groups = new Map<string, ThreadEntry[]>();
  for (const entry of entries) {
    if (entry.type === "plan") continue;
    const key = timelineEntryKey(scope, entry);
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  const waiting = new Set(state?.pendingUserActionTurnIds);
  const fragments = new Map<ChatVisibleResult, readonly (VisibleFragment & { id: string })[]>();
  const files: TimelineFileCandidate[] = [];
  const previousKey = before && identityKey(scope, before);
  const nextKey = after && identityKey(scope, after);
  const synchronization =
    state?.replayState === "active" || state?.status === "replaying" ? "replaying" : historyReady ? "ready" : "loading";
  const windowCompleteness: TurnPresentation["completeness"] =
    hasEarlier || hasLater ? "partial" : synchronization === "ready" ? "complete" : "unknown";
  const groupKeys = [...groups.keys()];
  const afterTurnIds = new Set(hasLater ? partialAfterTurnIds : undefined);
  const turns: ChatTimelineTurn[] = [];
  for (const [turnKey, group] of groups) {
    const turnId = entryIdentity(group[0]!).turnId ?? undefined;
    const candidates = turnId ? fileCandidates(turnKey, group) : [];
    // Same-turn file evidence is private and never grants a capability by itself.
    const knownPaths = candidates.length ? new Set(candidates.map(({ path }) => path)) : undefined;
    const user = group.find((entry) => entry.type === "user_message");
    const chunks: Array<VisibleFragment & { id: string }> = [];
    let publicError: PublicErrorInfo | undefined;
    for (const entry of group) {
      if (entry.type !== "assistant_message") continue;
      let text = "";
      for (const chunk of entry.chunks) if (chunk.type === "message") text += chunk.text;
      if (text) chunks.push({ ...visibleFragment(text, knownPaths), id: entry.id });
      publicError = copyTimelineError(entry.error) ?? publicError;
    }
    const visibleResult = Object.freeze({
      text: chunks
        .map(({ plain }) => plain)
        .filter(Boolean)
        .join("\n\n"),
    });
    fragments.set(visibleResult, chunks);
    const partialBefore = previousKey === turnKey;
    const partialAfter = nextKey === turnKey || (turnId !== undefined && afterTurnIds.has(turnId));
    const uncertainEdge =
      (hasEarlier && !previousKey && groupKeys[0] === turnKey) ||
      (hasLater && !nextKey && afterTurnIds.size === 0 && groupKeys.at(-1) === turnKey);
    const completeness =
      partialBefore || partialAfter
        ? "partial"
        : turnId && user && synchronization === "ready" && !uncertainEdge
          ? "complete"
          : "unknown";
    turns.push(
      Object.freeze({
        turnKey,
        turnId,
        userText: user ? visibleFragment(user.content, knownPaths).plain : undefined,
        presentation: Object.freeze({
          outcome: outcome(turnId, state),
          waitingForUser: turnId !== undefined && waiting.has(turnId),
          synchronization,
          completeness,
        }),
        partialBefore: partialBefore || undefined,
        partialAfter: partialAfter || undefined,
        visibleResult,
        publicError,
        changedFiles: Object.freeze([]),
      }),
    );
    if (resolveFiles) files.push(...candidates);
  }
  return { turns: Object.freeze(turns), fragments, files, windowCompleteness };
}
