import type { DocEntryContribution } from "./sync-doc-parse";

export function protocolTurnId(entryId: string, role: "user" | "assistant" | null): string | undefined {
  const suffix = `:${role ?? (entryId.endsWith(":user") ? "user" : "assistant")}`;
  return entryId.endsWith(suffix) ? entryId.slice(0, -suffix.length) || undefined : undefined;
}

function boundaryTurn(contribution: Map<string, DocEntryContribution>, edge: "first" | "last") {
  let position = edge === "first" ? Infinity : -1;
  let turn: string | undefined;
  for (const [entryId, entry] of contribution) {
    const recordIndex =
      edge === "last" ? Math.max(entry.firstRecordIndex, entry.parts.at(-1)?.index ?? -1) : entry.firstRecordIndex;
    if (edge === "first" ? recordIndex < position : recordIndex > position) {
      position = recordIndex;
      turn = protocolTurnId(entryId, entry.role);
    }
  }
  return turn;
}

const NO_PROVED_TURNS: readonly string[] = Object.freeze([]);

/** Preserve only bounded identities after authorized directory-window eviction. */
export function createLaterTurnEdges() {
  const edges = new Map<string, { preceding: string; turnId: string }>();
  return {
    remember(docId: string, preceding: string | undefined, contribution: Map<string, DocEntryContribution>) {
      const turnId = preceding && boundaryTurn(contribution, "first");
      if (!preceding || !turnId) return;
      edges.set(docId, { preceding, turnId });
      if (edges.size > 24) edges.delete(edges.keys().next().value!);
    },
    resolve(read: (id: string) => Map<string, DocEntryContribution> | undefined): readonly string[] {
      if (edges.size === 0) return NO_PROVED_TURNS;
      const turns = new Set<string>();
      for (const { preceding, turnId } of edges.values()) {
        const contribution = read(preceding);
        if (contribution && boundaryTurn(contribution, "last") === turnId) turns.add(turnId);
      }
      return Object.freeze([...turns]);
    },
    delete: (id: string) => edges.delete(id),
    clear: () => edges.clear(),
  };
}
