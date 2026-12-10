import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { useStickToBottomContext } from "use-stick-to-bottom";
import type { TimelineScrollAnchor } from "../../shell/chat-interface-types";

interface AnchorSnapshot {
  anchor: TimelineScrollAnchor;
  scrollTop: number;
  capturedAt: number;
  neighbors: readonly { key: string; offset: number }[];
}

function anchors(content: HTMLElement | null) {
  return Array.from(content?.querySelectorAll<HTMLElement>("[data-turn-id]") ?? []);
}

/** Restores inside the live chat scroll node, not a replacement shell. */
export function useTimelineScroll(scope: string, readonly: boolean) {
  const { scrollRef, contentRef, scrollToBottom, state, stopScroll } = useStickToBottomContext();
  const lifetime = useMemo(
    () => ({ scope, readonly, snapshots: new WeakMap<TimelineScrollAnchor, AnchorSnapshot>() }),
    [scope, readonly],
  );
  const { snapshots } = lifetime;
  const cancelRef = useRef<(() => void) | null>(null);
  const cancel = useCallback(() => cancelRef.current?.(), []);
  useLayoutEffect(
    () => () => {
      // Invalidate pending corrections before an authorization-scope change can paint.
      if (lifetime.snapshots === snapshots) cancel();
    },
    [cancel, lifetime, snapshots],
  );

  const capture = useCallback((): TimelineScrollAnchor | null => {
    const scroll = scrollRef.current;
    if (!scroll) return null;
    const bounds = scroll.getBoundingClientRect();
    const offsets = new Map<string, number>();
    let visibleKey: string | undefined;
    for (const node of anchors(contentRef.current)) {
      const key = node.dataset.turnId!;
      const box = node.getBoundingClientRect();
      if (!offsets.has(key)) offsets.set(key, box.top - bounds.top);
      // Classic may have several marked blocks for one turn; recover from that turn's first block.
      if (visibleKey === undefined && box.bottom > bounds.top && box.top < bounds.bottom) visibleKey = key;
    }
    const neighbors = Array.from(offsets, ([key, offset]) => ({ key, offset })).sort(
      (left, right) => Math.abs(left.offset) - Math.abs(right.offset),
    );
    const anchor = Object.freeze({
      historyScopeKey: scope,
      atBottom: state.isAtBottom,
      turnKey: visibleKey,
      offsetTop: visibleKey === undefined ? undefined : offsets.get(visibleKey),
    });
    snapshots.set(anchor, { anchor, scrollTop: scroll.scrollTop, neighbors, capturedAt: performance.now() });
    return anchor;
  }, [contentRef, scope, scrollRef, snapshots, state]);

  const restore = useCallback(
    (anchor: TimelineScrollAnchor | null) => {
      const saved = anchor && snapshots.get(anchor);
      const scroll = scrollRef.current;
      if (!saved || !scroll?.isConnected || performance.now() - saved.capturedAt > 500) return;
      cancel();
      snapshots.delete(saved.anchor);
      const nodesByKey = () => {
        const entries = new Map<string, HTMLElement>();
        for (const node of anchors(contentRef.current)) {
          const key = node.dataset.turnId!;
          if (!entries.has(key)) entries.set(key, node);
        }
        return entries;
      };
      const correct = () => {
        if (!scroll.isConnected || scrollRef.current !== scroll) return;
        if (saved.anchor.atBottom) {
          void scrollToBottom("instant");
          return;
        }
        const nodes = nodesByKey();
        const key = saved.anchor.turnKey;
        const match =
          key && nodes.has(key) && saved.anchor.offsetTop !== undefined
            ? { key, offset: saved.anchor.offsetTop }
            : saved.neighbors.find((neighbor) => nodes.has(neighbor.key));
        const node = match && nodes.get(match.key);
        const target =
          node && match
            ? scroll.scrollTop + node.getBoundingClientRect().top - scroll.getBoundingClientRect().top - match.offset
            : saved.scrollTop;
        scroll.scrollTop = Math.min(Math.max(0, target), Math.max(0, scroll.scrollHeight - scroll.clientHeight));
      };
      if (!saved.anchor.atBottom) stopScroll();
      const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
      const stop = () => {
        for (const id of ids) clearTimeout(id);
        for (const event of events) scroll.removeEventListener(event, stop, true);
        if (cancelRef.current === stop) cancelRef.current = null;
      };
      // Deferred Markdown/host layout is allowed a bounded correction window, not a persistent observer.
      const ids = [32, 100, 240].map((delay) => setTimeout(correct, delay));
      ids.push(setTimeout(stop, 241));
      for (const event of events) scroll.addEventListener(event, stop, { capture: true, passive: true });
      cancelRef.current = stop;
      correct();
    },
    [cancel, contentRef, scrollRef, scrollToBottom, snapshots, stopScroll],
  );

  useLayoutEffect(() => {
    let disposed = false;
    let detach: (() => void) | undefined;
    queueMicrotask(() => {
      if (disposed) return;
      const scroll = scrollRef.current;
      const content = contentRef.current;
      if (!scroll || !content || typeof MutationObserver === "undefined") return;
      const classic = () => content.querySelector("[data-ce-default-timeline]") !== null;
      let previousMode = classic();
      let previous = capture();
      let frame: number | undefined;
      const refresh = () => {
        if (frame === undefined)
          frame = requestAnimationFrame(() => {
            frame = undefined;
            previous = capture();
          });
      };
      // A host child can swap branches without a parent React commit. Observe the chat default marker
      // and restore the last stable anchor; streamed text does not count as a view switch.
      const observer = new MutationObserver(() => {
        const mode = classic();
        if (mode !== previousMode) {
          previousMode = mode;
          const saved = previous && snapshots.get(previous);
          if (saved) saved.capturedAt = performance.now();
          restore(previous);
          previous = capture();
        } else refresh();
      });
      const onScroll = () => {
        previous = capture();
      };
      observer.observe(content, { childList: true, subtree: true });
      scroll.addEventListener("scroll", onScroll, { passive: true });
      detach = () => {
        observer.disconnect();
        scroll.removeEventListener("scroll", onScroll);
        if (frame !== undefined) cancelAnimationFrame(frame);
      };
    });
    return () => {
      disposed = true;
      detach?.();
    };
  }, [capture, contentRef, restore, scrollRef, snapshots]);

  return useMemo(
    () => ({
      isAtBottom: () => state.isAtBottom,
      scrollToBottom: (behavior?: "instant" | "smooth") => {
        cancel();
        void scrollToBottom(behavior);
      },
      captureTurnAnchor: capture,
      restoreTurnAnchor: restore,
    }),
    [cancel, capture, restore, scrollToBottom, state],
  );
}
