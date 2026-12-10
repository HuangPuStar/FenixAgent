import type { YjsHistoryIncomplete, YjsWsOptions } from "@fenix/chat-channel";
import { useInsertionEffect, useMemo, useSyncExternalStore } from "react";
import type { getDocHubGenerations } from "../yjs/doc-hub";

type SyncComplete = Parameters<NonNullable<YjsWsOptions["onSyncComplete"]>>[0];
interface RecoveryAttempt {
  epoch: number;
  active: boolean;
  expectedSessionId: string | undefined;
  sessionIdLocked: boolean;
  required: Map<string, string | undefined>;
  covered: Map<string, string>;
}

const EMPTY = {
  historyRecovery: null,
  historyRecoveryRetrying: false,
  historyRecoveryAttempt: 0,
  retryHistoryRecovery: () => {},
};

function createHistoryRecovery(rcsSessionKey?: string) {
  const listeners = new Set<() => void>();
  let snapshot: Omit<typeof EMPTY, "historyRecovery"> & { historyRecovery: YjsHistoryIncomplete | null } = EMPTY;
  let attempt: RecoveryAttempt = {
    epoch: 0,
    active: false,
    expectedSessionId: undefined,
    sessionIdLocked: false,
    required: new Map(),
    covered: new Map(),
  };
  let active = false;
  let sessionId: string | null = null;
  let replacementGeneration: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const allowedDocs = new Set(rcsSessionKey ? [`chat:${rcsSessionKey}`, `session:${rcsSessionKey}`] : []);
  const publish = (next: typeof snapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const finishRetry = () => {
    clearTimer();
    if (snapshot.historyRecoveryRetrying) publish({ ...snapshot, historyRecoveryRetrying: false });
  };
  const createRetryAction = () => {
    const retryHistoryRecovery = () => {
      if (!active || snapshot.retryHistoryRecovery !== retryHistoryRecovery || snapshot.historyRecoveryRetrying) return;
      timer = setTimeout(() => {
        if (active && snapshot.retryHistoryRecovery === retryHistoryRecovery) finishRetry();
      }, 10_000);
      publish({
        ...snapshot,
        historyRecoveryRetrying: true,
        historyRecoveryAttempt: snapshot.historyRecoveryAttempt + 1,
      });
    };
    return retryHistoryRecovery;
  };
  const ownsConnection = (epoch: number) => active && attempt.epoch === epoch;
  const isCurrentConnection = (epoch: number) => ownsConnection(epoch) && attempt.active;
  return {
    mount() {
      active = true;
      return () => {
        active = false;
        attempt.active = false;
        clearTimer();
      };
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read: () => snapshot,
    ownsConnection,
    isCurrentConnection,
    beginConnection(expectedSessionId?: string) {
      if (!active) return -1;
      replacementGeneration = undefined;
      // 重连仍是同一个会话，但旧连接的覆盖证明不能继承。
      attempt = {
        epoch: attempt.epoch + 1,
        active: true,
        expectedSessionId,
        sessionIdLocked: snapshot.historyRecovery !== null && expectedSessionId !== undefined,
        required: new Map((snapshot.historyRecovery?.docs ?? []).map((doc) => [doc, undefined])),
        covered: new Map(),
      };
      return attempt.epoch;
    },
    closeConnection(epoch: number) {
      if (!ownsConnection(epoch)) return;
      attempt.active = false;
      attempt.covered.clear();
      finishRetry();
    },
    bindSession(next: string | null, generation?: string, replaced = false) {
      // 首个 ACP id 只是补全初次连接；只有已绑定会话改变或完整换代清空 id 才撤销旧失败。
      if (!active || (!next && !replaced)) return;
      if (sessionId && sessionId !== next) {
        replacementGeneration = generation;
        if (!attempt.sessionIdLocked) attempt.expectedSessionId = next ?? undefined;
        attempt.required = new Map((snapshot.historyRecovery?.docs ?? []).map((doc) => [doc, undefined]));
        attempt.covered.clear();
        clearTimer();
        if (snapshot.historyRecovery) {
          publish({
            ...snapshot,
            historyRecovery: {
              ...snapshot.historyRecovery,
              generation: generation ?? snapshot.historyRecovery.generation,
            },
            historyRecoveryRetrying: false,
            retryHistoryRecovery: createRetryAction(),
          });
        } else {
          publish({ ...EMPTY, historyRecoveryAttempt: snapshot.historyRecoveryAttempt });
        }
      } else {
        if (!attempt.expectedSessionId && next && !attempt.sessionIdLocked) attempt.expectedSessionId = next;
        if (replaced && replacementGeneration !== undefined) replacementGeneration = generation;
      }
      sessionId = next;
    },
    recordIncomplete(epoch: number, info: YjsHistoryIncomplete) {
      if (!isCurrentConnection(epoch)) return;
      if (replacementGeneration !== undefined && replacementGeneration !== info.generation) return;
      const docs = [...new Set(info.docs.filter((doc) => allowedDocs.has(doc)))];
      if (!docs.length) return;
      attempt.required = new Map(docs.map((doc) => [doc, info.generation]));
      attempt.covered.clear();
      clearTimer();
      publish({
        ...snapshot,
        historyRecovery: { ...info, docs },
        historyRecoveryRetrying: false,
        retryHistoryRecovery: createRetryAction(),
      });
    },
    complete(
      epoch: number,
      info: SyncComplete,
      generations: ReturnType<typeof getDocHubGenerations>,
      currentSessionId: string | null,
    ): boolean {
      const generation = info.generation;
      if (
        !isCurrentConnection(epoch) ||
        snapshot.historyRecovery === null ||
        !generation ||
        (attempt.expectedSessionId !== undefined && currentSessionId !== attempt.expectedSessionId)
      )
        return false;
      const current = attempt;
      const applied = new Map(generations.map(({ docName, generation }) => [docName, generation]));
      // 换代使旧证明失效；部分成功也只能在同一世代内累计。
      for (const [docName, proof] of current.covered) {
        if (proof !== generation || applied.get(docName) !== proof) current.covered.delete(docName);
      }
      for (const docName of info.docs) {
        if (!current.required.has(docName)) continue;
        const expected = current.required.get(docName);
        if (expected !== undefined && expected !== generation) continue;
        if (applied.get(docName) !== generation) continue;
        current.covered.set(docName, generation);
      }
      if (
        current.required.size === 0 ||
        [...current.required].some(
          ([doc, expected]) =>
            current.covered.get(doc) !== generation ||
            applied.get(doc) !== generation ||
            (expected !== undefined && expected !== generation),
        )
      )
        return false;
      current.required.clear();
      current.covered.clear();
      clearTimer();
      publish({ ...EMPTY, historyRecoveryAttempt: snapshot.historyRecoveryAttempt });
      return true;
    },
  };
}

/** 每次授权换代拥有独立状态和重试闭包；新渲染不会先读取上一代再清理。 */
export function useChatHistoryRecovery(key: string, rcsSessionKey?: string) {
  const scope = useMemo(() => ({ key, rcsSessionKey }), [key, rcsSessionKey]);
  const controller = useMemo(() => createHistoryRecovery(scope.rcsSessionKey), [scope]);
  useInsertionEffect(() => controller.mount(), [controller]);
  const snapshot = useSyncExternalStore(controller.subscribe, controller.read, () => EMPTY);
  return { controller, ...snapshot };
}
