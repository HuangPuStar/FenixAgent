/**
 * 待发送队列（peri steer）的动作编排：把队列区的三个操作收敛到控制面端口，并把失败变成可重试的提示。
 *
 * 为什么单独一个内部 hook：`ChatInterface` 已接近单文件 500 行红线，而这段逻辑与渲染无关
 * （能力位/开关判定、提交分流谓词、失败态与重试闭包、取回回填），抽出来才能同时守住红线与
 * 「队列只有 Session Doc 一份事实源」这条约束。
 *
 * 队列状态一律来自 `queue` 投影（Y.Doc），本 hook 不持有任何条目副本：三个操作只发出控制面
 * action，界面等 Y.Doc 回推后自然收敛（与用户消息由服务端写 Chat Doc 同一口径）。本地仅保存尚未交给 socket 或被明确拒绝的动作，按会话提供重试。
 */

import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ContentBlock } from "../../types";
import type { UserInputQueueEnqueueRequest, UserInputQueueItemView, UserInputQueueView } from "../chat-interface-types";

/** 动作未送达时的可重试提示（`retry` 重放同一动作）。 */
export interface UserInputQueueFailure {
  message: string;
  retry?: () => void;
}

/** 未送达的动作（按描述重放，避免在 useCallback 里写自引用闭包）。 */
type FailedAction =
  | { kind: "enqueue"; content: ContentBlock[]; originalDraft: string }
  | { kind: "dispatch"; inputIds: string[] }
  | { kind: "takeback"; inputId: string };

/** 同一实例内的业务上下文和 ACP 会话共同确定重试目标。 */
interface QueueTarget {
  instanceKey: string;
  scopeKey: string;
  sessionId: string | null;
}

interface QueueFailure extends QueueTarget {
  action: FailedAction;
}

/** 恢复项只保存在面板内存中，不能随 Y.Doc 同步到其他标签页。 */
export const UserInputQueueRecoveryContext = createContext<ReturnType<typeof useUserInputQueueRecovery> | null>(null);

/** 持有失败操作的组件应比连接状态界面存活更久。 */
export function useUserInputQueueRecovery() {
  return useState<QueueFailure[]>([]);
}

/** 入队即使同文也是独立提交，派发和取回则由已有队列项确定意图。 */
function sameOperation(a: FailedAction, b: FailedAction): boolean {
  if (a.kind === "takeback" && b.kind === "takeback") return a.inputId === b.inputId;
  if (a.kind === "dispatch" && b.kind === "dispatch") {
    return a.inputIds.length === b.inputIds.length && a.inputIds.every((id, index) => id === b.inputIds[index]);
  }
  return a === b;
}

function sameTarget(a: QueueTarget, b: QueueTarget): boolean {
  return a.instanceKey === b.instanceKey && a.scopeKey === b.scopeKey && a.sessionId === b.sessionId;
}

/** useUserInputQueueActions 选项。 */
export interface UserInputQueueActionsOptions extends QueueTarget {
  writable: boolean;
  connected: boolean;
  /** 能力位 `capabilities['peri.userInputQueue']`（宿主从 Session Doc agent.capabilities 派生） */
  supportsUserInputQueue?: boolean;
  /** Session Doc `userInputQueue` 投影；未注入时视为未启用 */
  queue?: UserInputQueueView | null;
  onEnqueueUserInput?: (request: UserInputQueueEnqueueRequest) => boolean;
  onDispatchUserInputs?: (inputIds: string[]) => boolean;
  onTakebackUserInput?: (inputId: string) => boolean;
  /**
   * 取回成功后把草稿交回输入岛。输入岛在已有正文后换行追加：覆盖会丢用户正在写的内容，
   * 忽略非空草稿则会让已撤出队列的条目失去落点（`ChatComposer` 的 `restore-draft` 事件语义，
   * 见 `../composer/composer-effects`）。
   */
  restoreDraft: (text: string) => void;
  /** 动作未送达的提示文案（由组件翻译后传入，本 hook 不依赖 i18n） */
  actionFailedMessage: string;
}

/** useUserInputQueueActions 返回值。 */
export interface UserInputQueueActions {
  /** 入队交互是否启用（能力位、队列 `enabled` 与入队端口同时为真） */
  enabled: boolean;
  /** 待展示项（已剔除 delivered / withdrawn） */
  items: readonly UserInputQueueItemView[];
  /** 队列非空：与 loading 一起决定下次提交是入队还是直发 */
  hasItems: boolean;
  /** 可「单发/取回」的项（state=queued 且端口在位） */
  canOperateItems: boolean;
  /** 可「全部发送」的项 id（state=queued） */
  queuedIds: readonly string[];
  canDispatch: boolean;
  canTakeback: boolean;
  failure: UserInputQueueFailure | null;
  hasOtherFailure: boolean;
  dismissFailure: () => void;
  /**
   * 入队：`content` 为本次提交归一化后的内容块，`originalDraft` 为用户原始草稿正文。
   * 返回是否发出（false 已写好失败提示）。签名与提交链路的 `onEnqueuePrompt` 逐字一致。
   */
  enqueue: (content: ContentBlock[], originalDraft: string) => boolean;
  /** 单发/全发：`inputIds` 为一项即单发，为全部 queued 即全发 */
  dispatch: (inputIds: string[]) => void;
  /** 取回：发出 takeback 并在成功后把草稿交回输入岛 */
  takeback: (inputId: string) => void;
}

const EMPTY_ITEMS: readonly UserInputQueueItemView[] = [];
const EMPTY_IDS: readonly string[] = [];

/** 取回回填文本：优先用户原始草稿，缺失或空串时回退队列项的可展示文本。 */
export function resolveTakebackDraft(item: UserInputQueueItemView): string {
  const draft = item.originalDraft;
  return draft && draft.length > 0 ? draft : item.content;
}

/**
 * 组装入队请求：空草稿归一为缺省。
 *
 * 「没有草稿」（纯图片/附件提交）与「空白草稿」对取回是同一件事——回填时都该退回可展示文本，
 * 因此不把空串写进请求（`UserInputQueueEnqueueRequest.originalDraft` 的可选语义即此）。
 */
function toEnqueueRequest(
  expectedSessionId: string,
  content: ContentBlock[],
  originalDraft: string,
  onConflict: () => void,
): UserInputQueueEnqueueRequest {
  return {
    expectedSessionId,
    onConflict,
    content,
    originalDraft: originalDraft.length > 0 ? originalDraft : undefined,
  };
}

/**
 * 编排待发送队列的三个操作。端口缺席时对应按钮不出现（`canDispatch` / `canTakeback`），
 * 不给用户一个点了没反应的按钮。
 */
export function useUserInputQueueActions({
  instanceKey,
  scopeKey,
  sessionId,
  writable,
  connected,
  supportsUserInputQueue,
  queue,
  onEnqueueUserInput,
  onDispatchUserInputs,
  onTakebackUserInput,
  restoreDraft,
  actionFailedMessage,
}: UserInputQueueActionsOptions): UserInputQueueActions {
  // 能力位、队列开关与入队端口三者同时为真才启用：任一为假时提交/渲染完全回退旧行为
  // （直发 send_prompt）。把端口也算进来是防线——缺端口而仍把提交改道入队，用户的提交会被静默丢弃。
  const enabled = Boolean(supportsUserInputQueue) && queue?.enabled === true && Boolean(onEnqueueUserInput);
  const items = enabled ? (queue?.items ?? EMPTY_ITEMS) : EMPTY_ITEMS;
  const canDispatch = enabled && connected && writable && Boolean(sessionId) && Boolean(onDispatchUserInputs);
  const canTakeback = enabled && connected && writable && Boolean(sessionId) && Boolean(onTakebackUserInput);
  const queuedIds: readonly string[] = enabled
    ? items.filter((item) => item.state === "queued").map((item) => item.inputId)
    : EMPTY_IDS;

  // WebSocket 按当前绑定路由，重试必须同时核对来源和此刻已提交的发送端口。
  const panelRecovery = useContext(UserInputQueueRecoveryContext);
  const localRecovery = useUserInputQueueRecovery();
  const [failures, setFailures] = panelRecovery ?? localRecovery;
  // 跨实例再切回时键相同，旧命令的冲突回执仍属于已结束的实例生命周期。
  const lifetime = useMemo(() => ({ instanceKey }), [instanceKey]);
  const target = useMemo(
    () => ({ lifetime, instanceKey, scopeKey, sessionId, writable, enabled, connected }),
    [lifetime, instanceKey, scopeKey, sessionId, writable, enabled, connected],
  );
  const current = useRef<typeof target | null>(null);
  useLayoutEffect(() => {
    current.current = target;
    return () => {
      current.current = null;
    };
  }, [target]);
  useLayoutEffect(() => {
    setFailures((entries) =>
      entries.some((entry) => entry.instanceKey !== instanceKey)
        ? entries.filter((entry) => entry.instanceKey === instanceKey)
        : entries,
    );
  }, [instanceKey, setFailures]);

  const failed = failures.find((entry) => sameTarget(entry, target));
  const retry = useRef<QueueFailure | undefined>(undefined);
  const dismissFailure = useCallback(() => {
    setFailures((entries) => entries.filter((entry) => entry !== failed));
  }, [failed, setFailures]);

  const retain = useCallback(
    (entry: QueueFailure) => {
      if (current.current?.lifetime !== lifetime) return;
      setFailures((entries) =>
        entries.some((item) => sameTarget(item, entry) && sameOperation(item.action, entry.action))
          ? entries
          : [...entries, entry],
      );
    },
    [lifetime, setFailures],
  );

  const run = useCallback(
    (action: FailedAction): boolean => {
      if (current.current !== target || !target.writable || !target.connected || !target.enabled || !target.sessionId)
        return false;
      switch (action.kind) {
        case "enqueue": {
          const { instanceKey, scopeKey, sessionId } = target;
          const onConflict = () => retain({ instanceKey, scopeKey, sessionId, action });
          return (
            onEnqueueUserInput?.(toEnqueueRequest(sessionId, action.content, action.originalDraft, onConflict)) ?? false
          );
        }
        case "dispatch":
          if (!action.inputIds.every((id) => items.some((item) => item.inputId === id && item.state === "queued")))
            return false;
          return onDispatchUserInputs?.(action.inputIds) ?? false;
        case "takeback": {
          const item = items.find((candidate) => candidate.inputId === action.inputId);
          if (item?.state !== "queued" || !onTakebackUserInput?.(action.inputId)) return false;
          restoreDraft(resolveTakebackDraft(item));
          return true;
        }
      }
    },
    [target, items, retain, onEnqueueUserInput, onDispatchUserInputs, onTakebackUserInput, restoreDraft],
  );

  const execute = useCallback(
    (action: FailedAction): boolean => {
      if (current.current !== target || !target.sessionId) return false;
      const sent = run(action);
      const matches = (entry: QueueFailure) => sameTarget(entry, target) && sameOperation(entry.action, action);
      if (sent) {
        if (retry.current && matches(retry.current)) retry.current = undefined;
        setFailures((entries) => (entries.some(matches) ? entries.filter((entry) => !matches(entry)) : entries));
      } else {
        retain({ instanceKey, scopeKey, sessionId: target.sessionId, action });
      }
      return sent;
    },
    [run, retain, target, instanceKey, scopeKey, setFailures],
  );

  const enqueue = useCallback(
    (content: ContentBlock[], originalDraft: string) => execute({ kind: "enqueue", content, originalDraft }),
    [execute],
  );
  const dispatch = useCallback(
    (inputIds: string[]) => {
      if (inputIds.length) execute({ kind: "dispatch", inputIds });
    },
    [execute],
  );
  const takeback = useCallback(
    (inputId: string) => {
      execute({ kind: "takeback", inputId });
    },
    [execute],
  );

  // 同一条失败动作只能成功一次，旧视图的回调和快速双击都不能重放。
  useLayoutEffect(() => {
    retry.current = failed;
    return () => {
      retry.current = undefined;
    };
  }, [failed]);
  const retryFailedAction = () => {
    if (!failed || retry.current !== failed || current.current !== target || !enabled || !connected || !writable)
      return;
    execute(failed.action);
  };
  const failure =
    failed && writable
      ? { message: actionFailedMessage, retry: enabled && connected ? retryFailedAction : undefined }
      : null;

  return {
    enabled,
    items,
    hasItems: items.length > 0,
    canOperateItems: canDispatch || canTakeback,
    queuedIds,
    canDispatch,
    canTakeback,
    failure,
    hasOtherFailure: failures.some((entry) => entry.instanceKey === instanceKey && !sameTarget(entry, target)),
    dismissFailure,
    enqueue,
    dispatch,
    takeback,
  };
}
