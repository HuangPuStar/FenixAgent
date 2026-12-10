import {
  createDeterministicRcsSessionId,
  PERI_USER_INPUT_QUEUE_CAPABILITY,
  type TerminalWsUiCode,
} from "@fenix/chat-channel";
import { useChatPageVisible } from "@fenix/web-runtime/hooks/use-page-visible";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatAuthState } from "../hooks/chat-auth-state";
import {
  bindLocalCreateToScope,
  isLocalCreateScope,
  type LocalCreateBinding,
  NO_LOCAL_CREATE,
  resolveNoReplaySession,
} from "../hooks/chat-replay-signal";
import type { ChatWsConnectionState } from "../hooks/chat-visible-reconnect";
import { applyChatHydration, useChatHydration } from "../hooks/use-chat-hydration";
import { useChatState } from "../hooks/use-chat-state";
import { useDocHubReplacementVersion } from "../hooks/use-doc-hub-replacement";
import { useSessionState } from "../hooks/use-session-state";
import { useSyncChatState } from "../hooks/use-sync-chat-state";
import { useUserInputQueue } from "../hooks/use-user-input-queue";
import { useYjsDebugDump } from "../hooks/use-yjs-debug-dump";
import { randomUUID } from "../lib/random-uuid";
import {
  applyDocHubUpdate,
  getDocHubGenerations,
  getDocHubSessionId,
  getDocHubStateVectors,
  replaceDocHubUpdate,
} from "../yjs/doc-hub";
import {
  buildYjsUrl,
  createYjsWs,
  readSyncChatOrganizationId,
  readSyncChatSwitch,
  resolveYjsWsCloseOutcome,
  type YjsWsState,
} from "../yjs/yjs-ws";
import { isLegacyFallbackUsable } from "./chat-error-presentation";
import type { UsePeriTaskViews } from "./chat-panel-host-ports";
import type { ChatPanelDerivedState, ChatPanelRuntime } from "./chat-panel-runtime-types";
import { useStableSyncSessionKey } from "./stable-sync-session-key";
import { useChatErrorNotices } from "./use-chat-error-notices";
import { useChatHistoryRecovery } from "./use-chat-history-recovery";
import { useChatPanelActions } from "./use-chat-panel-actions";
import { useLegacyFallbackPresentation } from "./use-legacy-fallback-presentation";

export type { ChatPanelCallbacks, ChatPanelRuntime } from "./chat-panel-runtime-types";
export type { StableSyncSessionKeyState } from "./stable-sync-session-key";
export { deriveStableSyncSessionKey, useStableSyncSessionKey } from "./stable-sync-session-key";

import { shouldBlockPromptOnIncompleteLegacy } from "./sync-authority";

/**
 * 装配 ChatPanel 的运行时。`agentId` 为空时不建连；`sessionId` 参与 RCS session id 派生，
 * 因此同一 agent 的不同会话拥有各自独立的 Y.Doc。
 *
 * `authState` / `userId` 与 `usePeriTaskViews` 由宿主注入（见 `chat-panel-host-ports.ts`）：前者来自
 * `@fenix/identity/web` 的 `useSession`（platform-impl，本包不得依赖），后者是本包 Y.Doc 上的 Peri Task
 * 投影订阅（owner 是 `@fenix/resource-task`，资源包同样不得依赖）。`userId` 与 `authState` 必须来自宿主的
 * 同一次 `useSession()`：`authState === "ready"` 与 `userId` 有值是同一个事实的两面，分开取数会引入竞态。
 */
export function useChatPanelRuntime({
  agentId,
  sessionId,
  authState,
  userId,
  usePeriTaskViews,
  timelineAccessScope,
  timelineRendererEnabled = false,
}: {
  agentId: string | null;
  sessionId?: string | null;
  authState: ChatAuthState;
  userId: string | undefined;
  usePeriTaskViews: UsePeriTaskViews;
  timelineAccessScope?: string;
  timelineRendererEnabled?: boolean;
}): ChatPanelRuntime {
  const [connectionState, setConnectionState] = useState<ChatWsConnectionState>("disconnected");
  const [initialSyncKey, setInitialSyncKey] = useState<string | null>(null);
  const [initialSyncProof, setInitialSyncProof] = useState<{
    docHubKey: string;
    acpSessionId: string | null;
    generation: string;
  } | null>(null);
  const { proof, resetBaseline, recordBaseline } = useLegacyFallbackPresentation();
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [autoReconnecting, setAutoReconnecting] = useState(false);
  const [terminalUiCode, setTerminalUiCode] = useState<TerminalWsUiCode | null>(null);
  const yjsWsRef = useRef<ReturnType<typeof createYjsWs> | null>(null);
  const pageVisible = useChatPageVisible();
  /** 本地 create 请求代次：每次 create 递增，load/resume 归零；scope 绑定在换代帧完成。 */
  const localCreateEpochRef = useRef(0);
  const localCreateBindingRef = useRef<LocalCreateBinding>(NO_LOCAL_CREATE);
  const previousMergeScopeRef = useRef<string | null>(null);
  const organizationId = readSyncChatOrganizationId();
  const rcsSessionKey =
    agentId && userId ? createDeterministicRcsSessionId(agentId, userId, sessionId ?? undefined) : undefined;
  const panelId = useId();
  // A renderer without a host scope still needs a private cache namespace; this is isolation, not authorization.
  const docHubKey =
    rcsSessionKey && timelineRendererEnabled
      ? JSON.stringify([rcsSessionKey, panelId, organizationId, userId, authState, timelineAccessScope ?? null])
      : rcsSessionKey && timelineAccessScope !== undefined
        ? JSON.stringify([rcsSessionKey, panelId, timelineAccessScope, authState])
        : (rcsSessionKey ?? `__pending_${agentId ?? "unknown"}`);
  // 默认新协议读取文本；旧连接保留历史、非文本和动作，直到新协议拥有完整历史恢复能力。
  const { state: chatState } = useChatState(docHubKey);
  const { state: legacySessionState, boundScopeKey: legacyBoundScopeKey } = useSessionState(docHubKey);
  const replacementVersion = useDocHubReplacementVersion(docHubKey);
  const mergeScope = `${docHubKey}:${replacementVersion}`;
  const legacyScopeReady = legacyBoundScopeKey === mergeScope;
  const hasCurrentInitialSyncProof = (acpSessionId: string | null) => {
    if (!initialSyncProof || initialSyncProof.docHubKey !== docHubKey || initialSyncProof.acpSessionId !== acpSessionId)
      return false;
    const generations = getDocHubGenerations(docHubKey, rcsSessionKey);
    return [`chat:${rcsSessionKey}`, `session:${rcsSessionKey}`].every((docName) =>
      generations.some((doc) => doc.docName === docName && doc.generation === initialSyncProof.generation),
    );
  };
  const syncSessionKey = useStableSyncSessionKey(docHubKey, legacyScopeReady ? legacySessionState.acpSessionId : null);
  const syncChatSearch = typeof window === "undefined" ? "" : window.location.search;
  const syncEnabled = readSyncChatSwitch(syncChatSearch);
  const {
    controller: recovery,
    historyRecovery,
    historyRecoveryRetrying,
    historyRecoveryAttempt,
    retryHistoryRecovery,
  } = useChatHistoryRecovery(JSON.stringify([organizationId, authState, docHubKey]), rcsSessionKey);
  const syncChat = useSyncChatState({
    enabled: syncEnabled && authState === "ready",
    agentId,
    instanceUid: sessionId ?? null,
    rcsSessionId: rcsSessionKey ?? null,
    organizationId,
    sessionKey: syncSessionKey,
    accessEpoch: timelineRendererEnabled || timelineAccessScope !== undefined ? docHubKey : undefined,
    projectionVersion: replacementVersion,
    connectionAttempt: reconnectAttempt,
  });
  const noticeScope = JSON.stringify([organizationId, mergeScope, syncSessionKey]);
  const {
    classifiedError,
    actionErrors,
    dismissActionError,
    setClassifiedError,
    showActionError,
    clearActionError,
    clearRecoveredConnectionError,
  } = useChatErrorNotices(noticeScope);
  // 本地 create 只认领紧随其后的换代：跨 scope 后失效，避免另一标签的远端 load 被当成新建。
  if (previousMergeScopeRef.current !== mergeScope) {
    localCreateBindingRef.current = bindLocalCreateToScope({
      epoch: localCreateEpochRef.current,
      scope: mergeScope,
      previousScope: previousMergeScopeRef.current,
      binding: localCreateBindingRef.current,
    });
    previousMergeScopeRef.current = mergeScope;
  }
  const localCreate = isLocalCreateScope(localCreateEpochRef.current, mergeScope, localCreateBindingRef.current);
  // 服务端 replay_complete（含零历史）与本地新建会话都无需等待回放；active 回放优先。
  const noReplaySession = legacyScopeReady
    ? resolveNoReplaySession({
        localCreate,
        replayState: legacySessionState.replayState,
        // timelineEmpty 只用于首次页面加载；会话切换必须等 replay_started/complete 的真实信号。
        timelineEmpty: replacementVersion === 0 && legacySessionState.timelineEmpty === true,
        hasMessages: legacySessionState.structuredMessages.length > 0,
      })
    : false;
  const syncTerminalError =
    syncChat.connection.status === "error" ||
    (syncChat.connection.status === "closed" && syncChat.connection.error !== null);
  // 同步已失效且旧通道历史不完整：旧通道不是可信权威，继续发送会让新问答落在不可见投影里。
  const syncDegradedBlocked = shouldBlockPromptOnIncompleteLegacy({
    legacyFallback: syncChat.legacyFallback,
    historyIncomplete: historyRecovery !== null,
  });
  // 换代（load/create）后旧通道才是这一代历史的权威：同步连接在新世代的空 Doc 上握手，
  // 回放又不进入同步 ingress，基线里没有可等的内容。继续让 blocked 等它只会把切换拖成 loading。
  // 首次连接（version 0）仍等同步基线，避免首屏先空/半截再补齐。
  const hydrationBlockedBySync = syncChat.connection.hydrating && replacementVersion === 0;
  const hydration = useChatHydration({
    scope: mergeScope,
    legacy: legacySessionState.structuredMessages,
    sync: syncChat.projection.messages,
    sourceReady: connectionState === "connected",
    replayActive: legacyScopeReady && legacySessionState.status === "replaying",
    liveActive:
      legacyScopeReady &&
      (timelineRendererEnabled
        ? hasCurrentInitialSyncProof(legacySessionState.acpSessionId ?? null)
        : initialSyncKey === docHubKey) &&
      legacySessionState.status === "responding",
    blocked: hydrationBlockedBySync,
    syncTerminalError,
    noReplaySession,
    localCreate,
  });
  const sessionState = useMemo(
    () =>
      applyChatHydration(legacySessionState, hydration, {
        syncEnabled,
        legacyFallback: syncChat.legacyFallback,
        noReplaySession,
        syncTerminalError,
      }),
    [legacySessionState, hydration, syncEnabled, syncChat.legacyFallback, noReplaySession, syncTerminalError],
  );
  const legacyBaselineUsable = isLegacyFallbackUsable({
    legacyFallback: true,
    connected: connectionState === "connected",
    scope: JSON.stringify([organizationId, docHubKey, replacementVersion]),
    sessionId: sessionState.acpSessionId ?? "",
    sessionReady: sessionState.sessionStatus === "ready",
    scopeReady: legacyScopeReady,
    hydrating: hydration.hydrating,
    replaying: sessionState.status === "replaying" || sessionState.replayState === "active",
    historyIncomplete: historyRecovery !== null,
    sendBlocked: syncDegradedBlocked,
    proof,
    generations: getDocHubGenerations(docHubKey, rcsSessionKey),
  });
  const legacyFallbackUsable = syncChat.legacyFallback && legacyBaselineUsable;
  const syncRecovered =
    legacyBaselineUsable && syncChat.connection.status === "ready" && !syncChat.connection.hydrating;
  useEffect(() => {
    if (classifiedError && syncRecovered) clearRecoveredConnectionError(true);
  }, [classifiedError, syncRecovered, clearRecoveredConnectionError]);
  // ACP session 是连接建立后的可变会话元数据，不属于 YJS transport identity。
  // 仅在真正重建连接时读取最新值用于刷新恢复；后续 session/load 更新不得触发断连。
  const acpSessionIdRef = useRef(sessionState.acpSessionId);
  acpSessionIdRef.current = sessionState.acpSessionId;
  // Peri Task 视图 — 只订阅 Session Doc 的 tasks/taskOrder 子树（DocHub 共享实例，
  // 与上面两个 hook 同一份 doc；Chat Doc token 流不触发本 selector 重算）。
  // 订阅能力由宿主注入（投影 owner 是资源包），调用方式与包内 hook 一致：顶层、无条件、传本包派生的 key。
  const { state: periTaskState } = usePeriTaskViews(docHubKey);
  useYjsDebugDump(chatState, sessionState);
  const { state: userInputQueue } = useUserInputQueue(docHubKey);

  const {
    sendViaWs,
    handleActionAck,
    handleActionError,
    handleConnectionLost,
    callbacks,
    preservedPrompt,
    retryPreservedPrompt,
    dismissPreservedPrompt,
  } = useChatPanelActions({
    wsRef: yjsWsRef,
    sessionId: sessionState.acpSessionId,
    localCreateEpochRef,
    localCreateBindingRef,
    syncDegradedBlocked,
    returnToLatestHistory: syncChat.returnToLatestHistory,
    showActionError,
    clearActionError,
    noticeScope,
  });

  // 重连会替换 socket；connected 必须驱动 effect 重绑心跳，旧 interval 自行停止。
  useEffect(() => {
    if (!pageVisible || connectionState !== "connected") return;
    const ws = yjsWsRef.current;
    if (!ws?.isConnected()) return;
    const interval = setInterval(() => {
      if (!ws.isConnected()) {
        clearInterval(interval);
        return;
      }
      ws.send({ type: "keep_alive" });
    }, 30_000);
    return () => clearInterval(interval);
  }, [pageVisible, connectionState]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 两种重试计数分别由 enter 和历史同步重试驱动，强制重建失效连接。
  useLayoutEffect(() => {
    if (!agentId) {
      setConnectionState("disconnected");
      return;
    }

    // 建连守卫（登录态维度）：userId 未就绪前 rcsSessionKey 无法派生，若此时建连，
    // 服务端快照会落入 __pending_* 占位 doc，switchDoc 后丢失（历史竞态根因）。
    // loading → 渲染层显示"加载用户信息"独立加载态（不占用"连接中"语义）；
    // failed → 明确错误态 + 重试出口，杜绝 auth 悬挂时 UI 永驻转圈的体验黑洞。
    if (authState === "loading") return;
    if (authState === "failed") {
      setConnectionState("error");
      return;
    }

    setConnectionState("connecting");
    if (!rcsSessionKey || !sessionId) return;
    const requestedAcpSessionId = acpSessionIdRef.current || undefined;
    const relayUrl = buildYjsUrl(agentId, {
      instanceUid: sessionId,
      rcsSessionId: rcsSessionKey,
      acpSessionId: requestedAcpSessionId,
    });
    // Keep the current ACP locator out of React dependencies; `acpSessionIdRef.current || undefined` is read per handshake.
    // The legacy fast path remains keyed by the proven `initialSyncKey === docHubKey` baseline.

    let disposed = false;
    let connectionEpoch = 0;
    let transportState: YjsWsState = "connecting";
    // 握手携带的 ACP scope 只用于校验本次连接的初始快照；一旦该会话在本连接内绑定过，
    // 后续 A→B 换代的同代双文档证明必须能为 B 签发，不能被握手时的旧 id 永久锁死。
    let handshakeSessionObserved = false;
    const observeHandshakeSession = () => {
      if (requestedAcpSessionId && getDocHubSessionId(docHubKey) === requestedAcpSessionId)
        handshakeSessionObserved = true;
    };
    const yjsWs = createYjsWs({
      url: relayUrl,
      onYjsUpdate: (docName, data, generation) => {
        if (disposed || !recovery.isCurrentConnection(connectionEpoch)) return;
        try {
          if (docName !== `chat:${rcsSessionKey}` && docName !== `session:${rcsSessionKey}`) return;
          applyDocHubUpdate(docHubKey, docName, generation ?? "", data);
          if (docName === `session:${rcsSessionKey}`) {
            recovery.bindSession(getDocHubSessionId(docHubKey), generation);
            observeHandshakeSession();
          }
        } catch (err) {
          console.warn("[Yjs] Failed to apply update:", err);
        }
      },
      onYjsReplace: (docName, generation, data) => {
        if (disposed || !recovery.isCurrentConnection(connectionEpoch)) return;
        if (docName !== `chat:${rcsSessionKey}` && docName !== `session:${rcsSessionKey}`) return;
        if (replaceDocHubUpdate(docHubKey, docName, generation, data)) {
          recovery.bindSession(getDocHubSessionId(docHubKey), generation, true);
          // 换代由两文档同代到齐才提交，触发提交的可能是 chat 帧；观察已提交的会话绑定。
          observeHandshakeSession();
        }
      },
      getYjsStateVectors: () => getDocHubStateVectors(docHubKey, rcsSessionKey),
      getYjsGenerations: () => getDocHubGenerations(docHubKey, rcsSessionKey),
      onError: (error) => {
        if (!disposed && recovery.isCurrentConnection(connectionEpoch)) setClassifiedError(error);
      },
      onHistoryIncomplete: (info) => {
        if (!disposed) recovery.recordIncomplete(connectionEpoch, info);
      },
      // 只有服务端显式确认本轮初始同步完成才算恢复：实时 update 会在握手期间穿插到达，
      // 若拿它当证据，缺失文档尚未交付就会提前解除发送门禁。
      onSyncComplete: (info) => {
        if (disposed || !recovery.isCurrentConnection(connectionEpoch)) return;
        const generations = getDocHubGenerations(docHubKey, rcsSessionKey);
        if (recordBaseline(docHubKey, organizationId, info, rcsSessionKey)) clearRecoveredConnectionError();
        // onopen 早于快照；快速显示实时回复前须确认本轮两个 Doc 都已交付。
        const currentSessionId = getDocHubSessionId(docHubKey);
        const recovered = recovery.complete(connectionEpoch, info, generations, currentSessionId);
        // 握手 scope 只约束首个快照：当前会话与它不符且从未在本连接内绑定过时，不能把过期
        // 会话快照当成初始证明；握手会话已出现过之后，换代必须能为新会话各自取得证明。
        if (
          info.generation &&
          (!requestedAcpSessionId || currentSessionId === requestedAcpSessionId || handshakeSessionObserved) &&
          [`chat:${rcsSessionKey}`, `session:${rcsSessionKey}`].every(
            (docName) =>
              info.docs.includes(docName) &&
              generations.some((doc) => doc.docName === docName && doc.generation === info.generation),
          ) &&
          (recovered || recovery.read().historyRecovery === null)
        ) {
          setInitialSyncKey(docHubKey);
          setInitialSyncProof({ docHubKey, acpSessionId: currentSessionId, generation: info.generation });
        }
      },
      onClose: (close) => {
        if (disposed || !recovery.ownsConnection(connectionEpoch)) return;
        recovery.closeConnection(connectionEpoch);
        handleConnectionLost();
        // 关闭码语义取自策略表（`resolveYjsWsCloseOutcome`，同一份知识，见 yjs-ws.ts）：
        // 终态码（4001 实例回收 / 4002 用户主动停止 / 4004 / 4500 / 4501 / 4502）客户端不会再自动重连，
        // 此时 autoReconnecting 必须为 false——否则 UI 谎报「正在自动重连」，而实际在等用户手动恢复。
        const outcome = resolveYjsWsCloseOutcome(close.code, close.reason);
        setAutoReconnecting(!outcome.terminal);
        // 终态码的 UI 语义留给渲染层；非终态断开（网络抖动/服务端重启）置空，避免上一次的语义残留。
        setTerminalUiCode(outcome.uiCode);
        // 本次重试未拿到快照就断开：失败仍可再次重试，历史缺失状态本身不能提前解除。
        // 非终态断开必须同步置 disconnected——若保持 connected，UI 显示已连接而 WS 实际
        // 断开，sendViaWs 会静默失败（消息无声消失）；disconnected 渲染分支
        // 由 autoReconnecting 标记展示"正在自动重连"轻提示。
        setConnectionState("disconnected");
      },
      onConnectionState: (state: YjsWsState) => {
        if (disposed) return;
        transportState = state;
        if (state === "connecting") {
          // 主动重建会屏蔽旧 socket 回调，恢复身份仍须随每次新连接失效。
          handleConnectionLost();
          connectionEpoch = recovery.beginConnection(requestedAcpSessionId);
        }
        if (!recovery.ownsConnection(connectionEpoch)) return;
        if (state === "connecting") {
          resetBaseline();
          setInitialSyncProof(null);
          setAutoReconnecting(false);
          // 重试/自动重连开始：历史缺失保持到缺失文档真正重新交付，连接事件不构成恢复证明。
          // 新连接开始即作废旧终止语义：先前「实例已停止」的空态不得跨过一次成功重连留存。
          setTerminalUiCode(null);
          setConnectionState("connecting");
        } else if (state === "connected") {
          setAutoReconnecting(false);
          setConnectionState("connected");
        } else if (state === "error") {
          setAutoReconnecting(false);
          handleConnectionLost();
          // 连接进入错误终态同样结束本次重试态；历史缺失保留，用户可再次点击重试。
          recovery.closeConnection(connectionEpoch);
          setConnectionState("error");
        } else {
          recovery.closeConnection(connectionEpoch);
          handleConnectionLost();
          setConnectionState("disconnected");
        }
      },
      onCommandEpoch: (epoch) => {
        if (disposed || !recovery.isCurrentConnection(connectionEpoch)) return;
        // 凭据到达后才开始只读补拉；每个连接轮次建立新意图，避免复用旧未知查询。
        sendViaWs({ action: "list_sessions", commandId: `${epoch}.${randomUUID()}` });
      },
      onActionAck: (ack) => {
        if (!disposed && recovery.isCurrentConnection(connectionEpoch)) handleActionAck(ack);
      },
      onActionError: (error) => {
        if (!disposed && recovery.isCurrentConnection(connectionEpoch)) handleActionError(error);
      },
    });

    yjsWs.connect();
    yjsWsRef.current = yjsWs;

    const onEntered = (event: Event) => {
      const detail: unknown = (event as CustomEvent<unknown>).detail;
      if (!detail || typeof detail !== "object" || !("envId" in detail) || !("instanceUid" in detail)) return;
      if (detail.envId !== agentId || detail.instanceUid !== sessionId) return;
      if (disposed || transportState === "connected" || transportState === "connecting") return;
      // 同步标记避免同一帧的重复通知创建多个重试；正常连接不打断正在进行的回复。
      transportState = "connecting";
      setReconnectAttempt((attempt) => attempt + 1);
    };
    window.addEventListener("agent:entered", onEntered);
    return () => {
      disposed = true;
      window.removeEventListener("agent:entered", onEntered);
      yjsWs.disconnect();
      yjsWsRef.current = null;
    };
    // enter 成功或历史同步重试会重建连接；身份与实例变化仍走同一建连守卫。
  }, [
    agentId,
    sessionId,
    rcsSessionKey,
    docHubKey,
    authState,
    sendViaWs,
    handleActionAck,
    handleActionError,
    handleConnectionLost,
    recovery,
    recordBaseline,
    resetBaseline,
    clearRecoveredConnectionError,
    setClassifiedError,
    historyRecoveryAttempt,
    reconnectAttempt,
  ]);

  const derivedState = useMemo((): ChatPanelDerivedState => {
    const caps = chatState.capabilities;
    const ms = chatState.modelState;
    const mds = chatState.modeState;

    const promptCaps = caps?.promptCapabilities as { image?: boolean } | undefined;
    const supportsImages = promptCaps?.image === true;

    const modelName = ms
      ? ms.availableModels.find((m: { modelId: string; name: string }) => m.modelId === ms.currentModelId)?.name
      : undefined;

    return {
      supportsImages,
      modelName,
      supportsLoadSession: !!(caps?.loadSession || caps?.sessionCapabilities),
      availableCommands: chatState.availableCommands,
      availableModes: mds?.availableModes ?? [],
      currentModeId: mds?.currentModeId ?? null,
      supportsModeSelection: mds != null && (mds.availableModes?.length ?? 0) > 0,
      // 待发送队列能力位：peri steer 契约键 `peri.userInputQueue`，缺省（旧 agent）为假——
      // 未声明的 agent 上队列交互整体不启用，提交维持直发。
      supportsUserInputQueue: caps?.[PERI_USER_INPUT_QUEUE_CAPABILITY] === true,
      tokenUsage: chatState.tokenUsage,
    };
  }, [
    chatState.capabilities,
    chatState.modelState,
    chatState.modeState,
    chatState.availableCommands,
    chatState.tokenUsage,
  ]);

  const currentSessionId = sessionState.acpSessionId ?? null;
  const timelineProofCurrent = hasCurrentInitialSyncProof(currentSessionId);
  const timelineSnapshotBound =
    legacyScopeReady &&
    (timelineRendererEnabled ? timelineProofCurrent : timelineAccessScope === undefined || timelineProofCurrent);

  return {
    authState,
    connectionState,
    classifiedError,
    actionErrors,
    dismissActionError,
    preservedPrompt,
    retryPreservedPrompt,
    dismissPreservedPrompt,
    historyRecovery,
    historyRecoveryRetrying,
    syncDegradedBlocked,
    legacyFallbackUsable,
    retryHistoryRecovery,
    autoReconnecting,
    terminalUiCode,
    rcsSessionKey,
    historyScopeKey: mergeScope,
    timelineSnapshotBound,
    timelineActive: pageVisible,
    timelineHistoryReady:
      legacyScopeReady && !hydration.hydrating && !syncDegradedBlocked && !historyRecovery && !syncChat.history.loading,
    chatState,
    sessionState,
    syncChat,
    periTasks: periTaskState.tasks,
    periTasksLoaded: periTaskState.loaded,
    userInputQueue,
    derivedState,
    callbacks,
  };
}
