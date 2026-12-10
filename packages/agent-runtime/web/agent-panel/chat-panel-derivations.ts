import { type ChatStateSnapshot, PERI_USER_INPUT_QUEUE_CAPABILITY } from "@fenix/chat-channel";
import type { ChatAuthState } from "../hooks/chat-auth-state";
import type { ChatPanelDerivedState } from "./chat-panel-runtime-types";

/** 为 DocHub 选择缓存命名空间；显式宿主 scope 与无 scope 的隔离规则不同。 */
export function resolveChatDocHubKey({
  agentId,
  rcsSessionKey,
  panelId,
  organizationId,
  userId,
  authState,
  timelineRendererEnabled,
  timelineAccessScope,
}: {
  agentId: string | null;
  rcsSessionKey: string | undefined;
  panelId: string;
  organizationId: string | null;
  userId: string | undefined;
  authState: ChatAuthState;
  timelineRendererEnabled: boolean;
  timelineAccessScope?: string;
}): string {
  return rcsSessionKey && timelineRendererEnabled
    ? JSON.stringify([rcsSessionKey, panelId, organizationId, userId, authState, timelineAccessScope ?? null])
    : rcsSessionKey && timelineAccessScope !== undefined
      ? JSON.stringify([rcsSessionKey, panelId, timelineAccessScope, authState])
      : (rcsSessionKey ?? `__pending_${agentId ?? "unknown"}`);
}

/** 从 Chat Doc 的能力/模型/模式子树投影展示态。 */
export function deriveChatPanelState(chatState: ChatStateSnapshot): ChatPanelDerivedState {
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
}

/** 正文快照只有在当前 scope 与证明同时成立时才绑定。 */
export function resolveTimelineSnapshotBound({
  legacyScopeReady,
  timelineRendererEnabled,
  timelineAccessScope,
  proofCurrent,
}: {
  legacyScopeReady: boolean;
  timelineRendererEnabled: boolean;
  timelineAccessScope?: string;
  proofCurrent: boolean;
}): boolean {
  return (
    legacyScopeReady && (timelineRendererEnabled ? proofCurrent : timelineAccessScope === undefined || proofCurrent)
  );
}
