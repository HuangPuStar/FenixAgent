import { Component, createContext, type ReactNode, useContext, useInsertionEffect, useMemo } from "react";
import { type OpenUIActionHandler, OpenUIActionProvider } from "../../openui/action-context";
import type {
  ChatTimelineRenderContext,
  ChatTimelineRenderer,
  ChatVisibleResult,
  TimelineFileAuthorizer,
  TimelineScrollAnchor,
  TimelineScrollAnchorHandle,
} from "../../shell/chat-interface-types";
import type { SessionStateSnapshot, StructuredMessage, ThreadEntry } from "../../types";
import { useTimelineFiles, verifyTimelineFile, withTimelineFiles } from "./timeline-files";
import { copyTimelineError, projectTimeline } from "./timeline-projection";
import { TimelineReadOnly, TimelineResultView } from "./timeline-result-view";
import { useTimelineScroll } from "./timeline-scroll";

export interface TimelineSlotOptions {
  renderer: ChatTimelineRenderer;
  scope: string;
  agentId?: string;
  sessionId?: string;
  snapshot?: SessionStateSnapshot;
  before?: StructuredMessage;
  after?: StructuredMessage;
  readonly: boolean;
  historyReady: boolean;
  hasLaterHistory: boolean;
  sessionReady: boolean;
  connectionState?: string;
  onQuote?: (text: string) => void;
  onSuggest?: (text: string) => void;
  authorizeFile?: TimelineFileAuthorizer;
  onOpenFile?: (environmentId: string, relativePath: string) => void;
  openUI: OpenUIActionHandler;
}

type Presentation = Pick<
  ChatTimelineRenderContext,
  | "emptyTitle"
  | "emptyDescription"
  | "hasEarlierHistory"
  | "earlierMessageCount"
  | "historyLoading"
  | "onLoadEarlierHistory"
>;

interface SlotProps extends Presentation {
  options: TimelineSlotOptions;
  entries: readonly ThreadEntry[];
  defaultBody: ReactNode;
}

const Publication = createContext<{
  ticket: symbol;
  defaultBody: ReactNode;
  fragments: ReturnType<typeof projectTimeline>["fragments"];
} | null>(null);

function PublishedDefault({ ticket }: { ticket: symbol }) {
  const publication = useContext(Publication);
  return publication?.ticket === ticket ? publication.defaultBody : null;
}

function PublishedResult({ ticket, result }: { ticket: symbol; result: ChatVisibleResult }) {
  const publication = useContext(Publication);
  const fragments = publication?.ticket === ticket ? publication.fragments.get(result) : undefined;
  return fragments ? <TimelineResultView fragments={fragments} /> : null;
}

function TimelineRendererCall({
  renderer,
  context,
}: {
  renderer: ChatTimelineRenderer;
  context: ChatTimelineRenderContext;
}) {
  try {
    return renderer(context);
  } catch {
    // React roots can log caught errors before componentDidCatch. Do not hand them host payloads.
    throw new Error("CE_TIMELINE_RENDER_FAILED");
  }
}

interface BoundaryProps {
  renderer: ChatTimelineRenderer;
  scroll: TimelineScrollAnchorHandle;
  fallback: ReactNode;
  children: ReactNode;
}

class TimelineBoundary extends Component<BoundaryProps, { failed: boolean; renderer: ChatTimelineRenderer }> {
  state = { failed: false, renderer: this.props.renderer };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: BoundaryProps, state: TimelineBoundary["state"]) {
    return props.renderer === state.renderer ? null : { renderer: props.renderer, failed: false };
  }

  getSnapshotBeforeUpdate(previous: BoundaryProps, priorState: TimelineBoundary["state"]) {
    return previous.renderer !== this.props.renderer || priorState.failed !== this.state.failed
      ? previous.scroll.captureTurnAnchor()
      : null;
  }

  componentDidUpdate(
    _previous: BoundaryProps,
    _priorState: TimelineBoundary["state"],
    anchor: TimelineScrollAnchor | null,
  ) {
    if (anchor) this.props.scroll.restoreTurnAnchor(anchor);
  }

  componentDidCatch() {
    console.error("Chat timeline renderer: render-failed");
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

const NO_PENDING_TURNS: readonly string[] = Object.freeze([]);

/** Owns a revocable publication. Mounting it is conditional on the authorized slot being enabled. */
export function TimelineSlot({ options, entries, defaultBody, ...presentation }: SlotProps) {
  const {
    scope,
    renderer,
    snapshot,
    readonly,
    agentId,
    before,
    after,
    hasLaterHistory,
    historyReady,
    authorizeFile,
    onOpenFile,
  } = options;
  const { hasEarlierHistory, earlierMessageCount, historyLoading } = presentation;
  const canResolveFiles = Boolean(agentId && authorizeFile && onOpenFile);
  const projection = useMemo(
    () =>
      projectTimeline({
        entries,
        scope,
        state: snapshot,
        before,
        after,
        hasEarlier: hasEarlierHistory,
        hasLater: hasLaterHistory,
        historyReady,
        resolveFiles: canResolveFiles,
      }),
    [entries, scope, snapshot, before, after, hasEarlierHistory, hasLaterHistory, historyReady, canResolveFiles],
  );
  const grants = useTimelineFiles(scope, projection.files, agentId, canResolveFiles ? authorizeFile : undefined);
  const turns = useMemo(() => withTimelineFiles(projection.turns, grants), [projection.turns, grants]);
  const scroll = useTimelineScroll(scope, readonly);
  // Separate scroll lifetime from streamed data: already scheduled corrections survive token updates.
  const scrollLease = useMemo(
    () => ({ live: false, scroll, renderer, anchors: new WeakSet<TimelineScrollAnchor>() }),
    [scroll, renderer],
  );
  useInsertionEffect(() => {
    scrollLease.live = true;
    return () => {
      scrollLease.live = false;
    };
  }, [scrollLease]);
  const owner = useMemo(
    () => ({
      controller: null as AbortController | null,
      ticket: Symbol(),
      revoked: false,
      publication: [
        turns,
        projection,
        renderer,
        scope,
        readonly,
        grants,
        options.onQuote,
        options.onSuggest,
        authorizeFile,
        onOpenFile,
        presentation.onLoadEarlierHistory,
        hasEarlierHistory,
        historyLoading,
      ],
    }),
    [
      turns,
      projection,
      renderer,
      scope,
      readonly,
      grants,
      options.onQuote,
      options.onSuggest,
      authorizeFile,
      onOpenFile,
      presentation.onLoadEarlierHistory,
      hasEarlierHistory,
      historyLoading,
    ],
  );
  useInsertionEffect(() => {
    owner.revoked = false;
    owner.controller = new AbortController();
    return () => {
      owner.revoked = true;
      owner.controller?.abort();
      owner.controller = null;
    };
  }, [owner]);
  const fallback = <OpenUIActionProvider value={options.openUI}>{defaultBody}</OpenUIActionProvider>;
  const pending = snapshot?.pendingUserActionTurnIds;
  const pendingTurns = pending?.length ? Object.freeze([...new Set(pending)]) : NO_PENDING_TURNS;
  const loading = snapshot?.loading;
  const context: ChatTimelineRenderContext = {
    agentId,
    sessionId: options.sessionId,
    historyScopeKey: scope,
    turns,
    preWindowed: true,
    windowCompleteness: projection.windowCompleteness,
    isLoading: snapshot?.loading != null,
    canCancel: !readonly && (snapshot?.canCancel ?? false),
    sessionReady: options.sessionReady,
    readonly,
    sessionStatus: snapshot?.sessionStatus ?? null,
    presentingStatus: snapshot?.status ?? null,
    // Loading labels can describe a tool or request; the extension only needs the CE stage and time.
    loadingState: loading ? Object.freeze({ kind: loading.kind, since: loading.since }) : null,
    replayState: snapshot?.replayState ?? null,
    timelineEmpty: snapshot?.timelineEmpty ?? null,
    connectionState: options.connectionState,
    sessionError: copyTimelineError(snapshot?.agentPublicError) ?? null,
    pendingUserActionTurnIds: pendingTurns,
    hasUnattributedPendingUserAction: snapshot?.hasUnattributedPendingUserAction ?? false,
    hasEarlierHistory,
    earlierMessageCount,
    hasLaterHistory,
    historyLoading,
    onLoadEarlierHistory: () => {
      if (owner.controller && hasEarlierHistory && !historyLoading) presentation.onLoadEarlierHistory();
    },
    actions: Object.freeze({
      quoteVisibleText:
        !readonly && options.onQuote
          ? (turnKey: string, range?: { start: number; end: number }) => {
              if (!owner.controller) return;
              const text = turns.find((turn) => turn.turnKey === turnKey)?.visibleResult.text;
              if (!text) return;
              const start = range?.start ?? 0;
              const end = range?.end ?? text.length;
              if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > text.length || end <= start)
                return;
              const startsInsideCodePoint = (index: number) => /[\uDC00-\uDFFF]/.test(text[index] ?? "");
              if (startsInsideCodePoint(start) || startsInsideCodePoint(end)) return;
              const selected = text.slice(start, end);
              if (selected.trim()) options.onQuote?.(selected);
            }
          : undefined,
      applySuggestedPrompt:
        !readonly && options.onSuggest
          ? (prompt: string) => {
              if (owner.controller && typeof prompt === "string" && prompt.trim()) options.onSuggest?.(prompt);
            }
          : undefined,
      openWorkspaceFile:
        grants.length && agentId && authorizeFile && onOpenFile
          ? (fileId: string) => {
              const grant = grants.find((file) => file.fileId === fileId);
              const signal = owner.controller?.signal;
              if (!grant || !signal) return;
              void verifyTimelineFile(authorizeFile, agentId, grant.path, signal).then((allowed) => {
                if (allowed && !signal.aborted && owner.controller?.signal === signal) onOpenFile(agentId, grant.path);
              });
            }
          : undefined,
    }),
    scrollAnchor: Object.freeze({
      isAtBottom: () => scrollLease.live && scroll.isAtBottom(),
      scrollToBottom: (behavior?: "instant" | "smooth") => {
        if (scrollLease.live) scroll.scrollToBottom(behavior);
      },
      captureTurnAnchor: () => {
        const anchor = scrollLease.live ? scroll.captureTurnAnchor() : null;
        if (anchor) scrollLease.anchors.add(anchor);
        return anchor;
      },
      restoreTurnAnchor: (anchor: TimelineScrollAnchor | null) => {
        if (scrollLease.live && anchor && scrollLease.anchors.has(anchor)) scroll.restoreTurnAnchor(anchor);
      },
    }),
    emptyTitle: presentation.emptyTitle,
    emptyDescription: presentation.emptyDescription,
    renderDefault: () => (owner.revoked ? null : <PublishedDefault ticket={owner.ticket} />),
    renderVisibleResult: (result: ChatVisibleResult) =>
      !owner.revoked && projection.fragments.has(result) ? (
        <PublishedResult ticket={owner.ticket} result={result} />
      ) : null,
  };
  return (
    <Publication.Provider value={{ ticket: owner.ticket, defaultBody: fallback, fragments: projection.fragments }}>
      <TimelineBoundary renderer={renderer} scroll={scroll} fallback={fallback}>
        <TimelineReadOnly>
          <TimelineRendererCall renderer={renderer} context={Object.freeze(context)} />
        </TimelineReadOnly>
      </TimelineBoundary>
    </Publication.Provider>
  );
}
