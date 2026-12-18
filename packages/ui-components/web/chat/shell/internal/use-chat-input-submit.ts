/** 首条正文按创建回执补发，输入岛与 OpenUI 保留原有的活跃会话触发策略。 */

import { useCallback, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { prepareImageContent } from "../../composer/chat-image-content";
import type { CompressImage } from "../../composer/composer-file-processing";
import { buildPromptText } from "../../composer/composer-prompt";
import type { ChatInputMessage, ContentBlock } from "../../types";
import type { ChatInterfaceProps, ChatNotice, SessionCreateReceipt } from "../chat-interface-types";
import { type InterruptedSend, useChatDraftRecovery } from "./use-chat-draft-recovery";

// ChatPanel 等待创建回执最多 15 秒。收到回执后重新计时，给投影同步和在途直发独立的等待时间。
const PENDING_SEND_TIMEOUT_MS = 20_000;
const ACTIVE_SESSION_TIMEOUT_MS = 10_000;

/** 待会话就绪的缓存提交：内容块 + 这次提交的意图（直发 / 入队）。 */
interface PendingSend {
  timer?: ReturnType<typeof setTimeout>;
  instanceKey?: string;
  message: ChatInputMessage;
  blocks: ContentBlock[];
  hidden: ContentBlock[];
  enqueue: boolean;
  requireCreateReceipt: boolean;
  createdSessionId?: string;
  scopeKey?: string;
}

/** useChatInputSubmit 选项。 */
export interface ChatInputSubmitOptions {
  /** 当前是否正在等待 agent 响应 */
  isLoading: boolean;
  /** YJS 投影的活跃会话 ID；为空时提交会先创建会话 */
  activeSessionId: string | null;
  /** 恢复列表仅在同一实例内跨业务上下文保留。 */
  instanceKey?: string;
  /** 懒创建允许 ACP 会话换代，但不能跨实例或业务上下文补发。 */
  pendingScopeKey?: string;
  /** 正文补发与首次点击共用只读、初始化和投影归属限制。 */
  pendingEnabled?: boolean;
  /** 原版输入岛允许宿主只提供 Chat Doc，无需等待可选的 Session Doc。 */
  composerEnabled?: boolean;
  /** 宿主已明确断开连接时禁止手动重试。 */
  connected?: boolean;
  /**
   * 本次提交是否走待发送队列（入队）。
   *
   * 由渲染层按队列可用性与会话状态给出：`队列可用 && (turn 运行中 || 队列非空)`。为假时保持
   * 原行为——直发 `send_prompt`，且 turn 运行中不提交。
   */
  queueSubmitActive?: boolean;
  /**
   * 入队出口（`enqueue_user_input`）；返回是否真正写入 socket。
   *
   * 未提供时 `queueSubmitActive` 视为不可用（回退直发），避免出现「按了发送什么也没发生」；
   * 未送达的提示与重试由队列区承载（见 `./use-user-input-queue-actions`），此处不重复提示。
   */
  onEnqueuePrompt?: (content: ContentBlock[], originalDraft: string) => boolean;
  /** 场景提示词（仅首条消息注入，隐藏不显示） */
  scenePrompt?: string;
  /** 上下文队列作用域（传给 `flushContext`） */
  contextScope?: string;
  /**
   * 取出并清空当前作用域的上下文队列（源为宿主 `@/src/lib/context-queue.flushContext`，属有状态模块级队列，
   * 未复制进包内）；未提供时本次提交不注入上下文块。
   */
  flushContext?: (scope?: string) => string | null;
  /**
   * 发送前的图片二次压缩（>2MiB 时归一为 JPEG）。源实现在发送边界无条件压缩；纯化后压缩能力
   * 由宿主注入（`compressImage` 端口），但**输入岛与发送边界必须用同一个端口**：输入岛压缩后
   * 体积仍可能越过 2MiB 阈值，缺这一步就失去源实现「发出图片 ≤2MiB」的保证。未提供时不压缩。
   */
  compressImage?: CompressImage;
  /** 懒创建会话；返回值是创建回执（见 `ChatInterfaceProps.onCreateSession`） */
  onCreateSession: () => SessionCreateReceipt | Promise<SessionCreateReceipt>;
  onSendPrompt: ChatInterfaceProps["onSendPrompt"];
  /** 图片准备失败时的提示出口（替代 sonner toast） */
  onNotice?: (notice: ChatNotice) => void;
  /** 图片准备失败的提示文案（由组件翻译后传入，hook 自身不依赖 i18n） */
  imagePrepareFailedMessage: string;
  /** 会话创建失败的提示文案（同上，由组件翻译后传入） */
  sessionCreateFailedMessage: string;
  /** 发送 prompt 失败的提示文案（同上；含会话就绪后的自动补发失败） */
  sendPromptFailedMessage: string;
}

/**
 * 归一化提交内容，在发送端口接手前保留未能派发的正文草稿。
 */
export function useChatInputSubmit({
  isLoading,
  activeSessionId,
  instanceKey,
  pendingScopeKey,
  pendingEnabled = true,
  composerEnabled = true,
  connected = true,
  queueSubmitActive,
  onEnqueuePrompt,
  scenePrompt,
  contextScope,
  flushContext,
  compressImage,
  onCreateSession,
  onSendPrompt,
  onNotice,
  imagePrepareFailedMessage,
  sessionCreateFailedMessage,
  sendPromptFailedMessage,
}: ChatInputSubmitOptions) {
  const recovery = useChatDraftRecovery(instanceKey, pendingScopeKey, activeSessionId, composerEnabled);
  const { recover: preserve, recoverInput, editing, draft, dismissDraft } = recovery;

  // 场景提示词是否已注入（仅首条消息）
  const scenePromptUsedRef = useRef(false);
  // 缓存用户首次发送的 prompt，等 activeSessionId 就绪后自动发送
  const pendingSendRef = useRef<PendingSend | null>(null);
  // 已绑定会话的普通直发不再占用懒创建槽，否则切走后新会话的首条消息会被当作重复提交。
  const waitingDirectRef = useRef<InterruptedSend | null>(null);
  // 切换业务只撤销自动发送。正在等回执的正文仍需确认目标，且不能占用新业务的创建槽。
  const awaitingReceipt = useRef(new Set<PendingSend>());
  // 直发在途标记：同步置位，覆盖 `isLoading` 投影更新前的重复提交（例如快速双击 OpenUI 按钮）。
  // 只约束直发；入队路径不受影响。
  const directSendInFlightRef = useRef(false);
  // 只在恢复按钮可见时订阅直发状态，普通发送不需要额外渲染整个外壳。
  const retryBusyListener = useRef<((busy: boolean) => void) | null>(null);
  const [retryBusy, setRetryBusy] = useState(false);
  useLayoutEffect(() => {
    if (!draft || draft.kind === "body") return;
    setRetryBusy(directSendInFlightRef.current);
    retryBusyListener.current = setRetryBusy;
    return () => {
      retryBusyListener.current = null;
    };
  }, [draft]);
  // 在途直发结束时只唤醒一次渲染，补发由最新提交的 effect 决定，Promise 不持有旧发送入口。
  const [, wakePendingSend] = useReducer((version: number) => version + 1, 0);
  const sendDirect = useCallback(
    async (blocks: ContentBlock[]) => {
      directSendInFlightRef.current = true;
      retryBusyListener.current?.(true);
      try {
        return (await onSendPrompt(blocks)) !== false;
      } catch (error) {
        console.error("[ChatInterface] Failed to send prompt:", error);
        onNotice?.({ level: "error", message: sendPromptFailedMessage });
        return false;
      } finally {
        directSendInFlightRef.current = false;
        retryBusyListener.current?.(false);
        if (pendingSendRef.current || waitingDirectRef.current) wakePendingSend();
      }
    },
    [onSendPrompt, onNotice, sendPromptFailedMessage],
  );

  const clearPendingSend = useCallback((pending: PendingSend) => {
    if (pendingSendRef.current === pending) pendingSendRef.current = null;
    awaitingReceipt.current.delete(pending);
    clearTimeout(pending.timer);
  }, []);

  // 图片准备可能跨越多次会话切换，恢复提交只能留在发起时的可写会话。
  const scope = useMemo(
    () => ({ instanceKey, pendingScopeKey, activeSessionId, composerEnabled, queueSubmitActive, isLoading }),
    [instanceKey, pendingScopeKey, activeSessionId, composerEnabled, queueSubmitActive, isLoading],
  );
  const committed = useRef<typeof scope | null>(null);
  useLayoutEffect(() => {
    committed.current = scope;
    return () => {
      committed.current = null;
    };
  }, [scope]);

  useLayoutEffect(() => {
    return () => {
      for (const item of awaitingReceipt.current) {
        if (item.instanceKey === instanceKey) clearPendingSend(item);
      }
    };
  }, [instanceKey, clearPendingSend]);
  useLayoutEffect(
    () => () => {
      if (pendingSendRef.current) clearPendingSend(pendingSendRef.current);
      waitingDirectRef.current = null;
    },
    [clearPendingSend],
  );
  // 等待期间只持有数据，真正派发时选用最新入口。被拒绝的消息不自动重放。
  const dispatchBound = useCallback(
    async (record: InterruptedSend) => {
      if (await sendDirect(record.blocks)) return;
      if (committed.current && committed.current.instanceKey === record.instanceKey) preserve(record);
    },
    [sendDirect, preserve],
  );

  // 已确定目标的消息离开原会话后交给用户处理，避免切回时突然发出或切换业务时无声丢失。
  useLayoutEffect(() => {
    const waiting = waitingDirectRef.current;
    if (waiting && (waiting.scopeKey !== pendingScopeKey || waiting.targetSessionId !== activeSessionId)) {
      waitingDirectRef.current = null;
      if (waiting.instanceKey === instanceKey) preserve(waiting);
      else onNotice?.({ level: "warning", message: sendPromptFailedMessage });
    }
    const pending = pendingSendRef.current;
    if (pending && pending.scopeKey !== pendingScopeKey) {
      if (pending.instanceKey === instanceKey && pending.requireCreateReceipt && !pending.createdSessionId) {
        pendingSendRef.current = null;
        awaitingReceipt.current.add(pending);
        return;
      }
      clearPendingSend(pending);
      if (pending.instanceKey === instanceKey) {
        recoverInput(pending.message, pending.hidden, pending.scopeKey, pending.createdSessionId);
      } else onNotice?.({ level: "warning", message: sendPromptFailedMessage });
      return;
    }
    if (!activeSessionId) return;
    if (pending && !pending.requireCreateReceipt) {
      clearPendingSend(pending);
      if (pending.enqueue) {
        onEnqueuePrompt?.(pending.blocks, pending.message.text);
      } else {
        waitingDirectRef.current = {
          kind: "direct",
          instanceKey,
          scopeKey: pendingScopeKey,
          targetSessionId: activeSessionId,
          blocks: pending.blocks,
        };
      }
    }
    if (composerEnabled && !directSendInFlightRef.current && waitingDirectRef.current) {
      const ready = waitingDirectRef.current;
      waitingDirectRef.current = null;
      void dispatchBound(ready);
    }
    if (
      !pending?.requireCreateReceipt ||
      !pendingEnabled ||
      pending.scopeKey !== pendingScopeKey ||
      activeSessionId !== pending.createdSessionId
    )
      return;
    if (pending.enqueue) {
      clearPendingSend(pending);
      onEnqueuePrompt?.(pending.blocks, pending.message.text);
      return;
    }
    if (directSendInFlightRef.current) return;
    clearPendingSend(pending);
    void dispatchBound({
      kind: "direct",
      instanceKey,
      scopeKey: pending.scopeKey,
      targetSessionId: activeSessionId,
      blocks: pending.blocks,
    });
  });

  const submit = useCallback(
    async (
      message: ChatInputMessage,
      options?: { requireCreateReceipt?: boolean; composer?: boolean; retryHidden?: ContentBlock[] },
    ) => {
      const restored = options?.composer ? editing.current?.draft : undefined;
      const retained = options?.retryHidden ?? restored?.hidden ?? [];
      const returnInput = () => {
        if (committed.current && committed.current.instanceKey === scope.instanceKey) {
          recoverInput(message, retained, pendingScopeKey, activeSessionId || undefined);
        }
      };
      const draftText = buildPromptText(message).trim();
      const images = message.images || [];
      const attachmentReferences = (message.attachments ?? [])
        .filter((attachment) => !draftText.includes(`@./${attachment.path}`))
        .map((attachment) => `@./${attachment.path}`);
      const text = [draftText, ...attachmentReferences].filter(Boolean).join("\n");
      const quoteContext = message.quoteContext?.trim();

      // 队列可用时，turn 运行中也要收下这次提交（入队，不打断执行）；
      // 队列不可用时保持原行为：运行中直接忽略提交。
      const enqueueIntent = Boolean(queueSubmitActive && onEnqueuePrompt);
      if ((!text && images.length === 0 && !quoteContext) || (isLoading && !enqueueIntent)) return;

      const contentBlocks: ContentBlock[] = [];

      if (text) {
        contentBlocks.push({ type: "text", text });
      }

      // 图片失败时保留整条输入，不能静默发送残缺的消息。
      for (const image of images) {
        try {
          contentBlocks.push(await prepareImageContent(image, compressImage));
        } catch (error) {
          returnInput();
          console.error("[ChatInterface] Failed to prepare image:", error);
          onNotice?.({ level: "error", message: imagePrepareFailedMessage });
          return;
        }
      }

      // 引用属于本次提交，直接随 prompt 原子传递；仍使用 system-reminder 协议供 Agent 识别，
      // 但 Chat 历史投影会隐藏这类内部上下文。
      if (quoteContext) {
        contentBlocks.unshift({ type: "text", text: `<system-reminder>\n${quoteContext}\n</system-reminder>` });
      }

      if (contentBlocks.length === 0) return;

      if (committed.current !== scope || !scope.composerEnabled) {
        returnInput();
        return;
      }
      // 被同步守卫拒绝的提交不能提前取走下一条消息的上下文。
      if (!activeSessionId ? pendingSendRef.current : !enqueueIntent && directSendInFlightRef.current) {
        if (options?.composer || options?.retryHidden) returnInput();
        return;
      }
      const hidden = [...retained];
      // 注入场景提示词（仅第一条消息，隐藏不显示）
      if (scenePrompt && !scenePromptUsedRef.current) {
        hidden.push({ type: "text", text: scenePrompt });
        scenePromptUsedRef.current = true;
      }

      // 注入上下文队列（flush 后清空；队列实现由宿主注入）
      const contextBlock = flushContext?.(contextScope);
      if (contextBlock) {
        hidden.unshift({ type: "text", text: contextBlock });
      }

      const blocks = [...hidden, ...contentBlocks];

      // 无活跃会话时先创建会话，prompt 缓存到 pendingSendRef，等 activeSessionId 就绪后由上方 effect 自动发送
      if (!activeSessionId) {
        const pending: PendingSend = {
          instanceKey: scope.instanceKey,
          message,
          blocks,
          hidden,
          enqueue: enqueueIntent,
          requireCreateReceipt: Boolean(options?.requireCreateReceipt || restored || options?.retryHidden),
          scopeKey: pendingScopeKey,
        };
        pendingSendRef.current = pending;
        const tracked = () => pendingSendRef.current === pending || awaitingReceipt.current.has(pending);
        const recover = () => {
          if (!tracked()) return;
          clearPendingSend(pending);
          if (pending.requireCreateReceipt) {
            recoverInput(message, pending.hidden, pending.scopeKey, pending.createdSessionId);
          }
        };
        pending.timer = setTimeout(
          recover,
          pending.requireCreateReceipt ? PENDING_SEND_TIMEOUT_MS : ACTIVE_SESSION_TIMEOUT_MS,
        );
        try {
          const receipt = await onCreateSession();
          if (!pending.requireCreateReceipt || !tracked()) return;
          pending.createdSessionId = receipt || undefined;
          if (!receipt || awaitingReceipt.current.has(pending)) {
            recover();
            return;
          }
          clearTimeout(pending.timer);
          pending.timer = setTimeout(recover, PENDING_SEND_TIMEOUT_MS);
          wakePendingSend();
        } catch (err) {
          if (!tracked()) return;
          console.error("[ChatInterface] Failed to create session:", err);
          recover();
          if (!pending.requireCreateReceipt) onNotice?.({ level: "error", message: sessionCreateFailedMessage });
        }
        return;
      }

      // 入队：把这条提交挂到待发送队列，当前执行不被打断（派发由队列区的单发/全发决定）。
      // 队列区自身承载失败提示与重试入口，此处不重复提示。
      if (enqueueIntent) {
        onEnqueuePrompt?.(blocks, message.text);
        return;
      }

      await dispatchBound({
        kind: "direct",
        instanceKey: scope.instanceKey,
        scopeKey: pendingScopeKey,
        targetSessionId: activeSessionId,
        blocks,
      });
    },
    [
      isLoading,
      scope,
      editing,
      recoverInput,
      dispatchBound,
      onEnqueuePrompt,
      queueSubmitActive,
      scenePrompt,
      activeSessionId,
      pendingScopeKey,
      onCreateSession,
      contextScope,
      flushContext,
      compressImage,
      onNotice,
      imagePrepareFailedMessage,
      sessionCreateFailedMessage,
      clearPendingSend,
    ],
  );
  const retryEnabled = connected && composerEnabled && !isLoading && !queueSubmitActive && !retryBusy;
  const retrying = useRef(false);
  const retryDirect = async () => {
    if (!draft || draft.kind === "body" || !retryEnabled || retrying.current || directSendInFlightRef.current) return;
    retrying.current = true;
    try {
      if (draft.kind === "input") {
        // 重新准备会接手失败恢复，先移出当前项，避免保留两份。
        dismissDraft();
        await submit(draft.message, { retryHidden: draft.hidden });
      } else if (await sendDirect(draft.blocks)) dismissDraft();
    } finally {
      retrying.current = false;
    }
  };
  return {
    submit,
    retryDirect,
    retryEnabled,
    retryBusy,
    draft,
    dismissDraft,
    canRestore: recovery.canRestore,
    takeDraft: recovery.takeDraft,
    onDraftChange: recovery.onDraftChange,
    onDraftReplace: recovery.onDraftReplace,
    composerRef: recovery.composerRef,
    hasOtherDraft: recovery.hasOtherDraft,
  };
}
