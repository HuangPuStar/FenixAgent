import { useEffect, useMemo } from "react";
import { applyChatHydration, type useChatHydration } from "../hooks/use-chat-hydration";
import type { useSessionState } from "../hooks/use-session-state";
import type { useSyncChatState } from "../hooks/use-sync-chat-state";
import { getDocHubGenerations } from "../yjs/doc-hub";
import { isLegacyFallbackUsable } from "./chat-error-presentation";
import type { useChatErrorNotices } from "./use-chat-error-notices";
import type { useLegacyFallbackPresentation } from "./use-legacy-fallback-presentation";

/**
 * 合并同步投影与旧通道历史，并推导旧回退是否可用。
 *
 * 这一段同时依赖会话投影、历史缺口与连接状态，单独成 hook 以避免运行时文件继续膨胀；
 * 返回的 `syncRecovered` 只用于清理已恢复的连接错误，不改变连接状态机。
 */
export function useChatPanelSessionProjection({
  legacySessionState,
  hydration,
  syncEnabled,
  syncLegacyFallback,
  noReplaySession,
  syncTerminalError,
  connectionConnected,
  organizationId,
  docHubKey,
  replacementVersion,
  legacyScopeReady,
  historyIncomplete,
  sendBlocked,
  proof,
  rcsSessionKey,
  syncConnectionStatus,
  syncHydrating,
  classifiedError,
  clearRecoveredConnectionError,
}: {
  legacySessionState: ReturnType<typeof useSessionState>["state"];
  hydration: ReturnType<typeof useChatHydration>;
  syncEnabled: boolean;
  syncLegacyFallback: boolean;
  noReplaySession: boolean;
  syncTerminalError: boolean;
  connectionConnected: boolean;
  organizationId: string | null;
  docHubKey: string;
  replacementVersion: number;
  legacyScopeReady: boolean;
  historyIncomplete: boolean;
  sendBlocked: boolean;
  proof: ReturnType<typeof useLegacyFallbackPresentation>["proof"];
  rcsSessionKey: string | undefined;
  syncConnectionStatus: ReturnType<typeof useSyncChatState>["connection"]["status"];
  syncHydrating: boolean;
  classifiedError: ReturnType<typeof useChatErrorNotices>["classifiedError"];
  clearRecoveredConnectionError: ReturnType<typeof useChatErrorNotices>["clearRecoveredConnectionError"];
}) {
  const sessionState = useMemo(
    () =>
      applyChatHydration(legacySessionState, hydration, {
        syncEnabled,
        legacyFallback: syncLegacyFallback,
        noReplaySession,
        syncTerminalError,
      }),
    [legacySessionState, hydration, syncEnabled, syncLegacyFallback, noReplaySession, syncTerminalError],
  );
  const legacyBaselineUsable = isLegacyFallbackUsable({
    legacyFallback: true,
    connected: connectionConnected,
    scope: JSON.stringify([organizationId, docHubKey, replacementVersion]),
    sessionId: sessionState.acpSessionId ?? "",
    sessionReady: sessionState.sessionStatus === "ready",
    scopeReady: legacyScopeReady,
    hydrating: hydration.hydrating,
    replaying: sessionState.status === "replaying" || sessionState.replayState === "active",
    historyIncomplete,
    sendBlocked,
    proof,
    generations: getDocHubGenerations(docHubKey, rcsSessionKey),
  });
  const legacyFallbackUsable = syncLegacyFallback && legacyBaselineUsable;
  const syncRecovered = legacyBaselineUsable && syncConnectionStatus === "ready" && !syncHydrating;
  useEffect(() => {
    if (classifiedError && syncRecovered) clearRecoveredConnectionError(true);
  }, [classifiedError, syncRecovered, clearRecoveredConnectionError]);
  return { sessionState, legacyFallbackUsable };
}
