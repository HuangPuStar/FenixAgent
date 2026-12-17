/** 首条正文按创建回执补发，输入岛与 OpenUI 保留原有的活跃会话触发策略。 */

import { useCallback, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { prepareImageContent } from "../../composer/chat-image-content";
import type { CompressImage } from "../../composer/composer-file-processing";
import { buildPromptText } from "../../composer/composer-prompt";
import type { ChatInputMessage, ContentBlock } from "../../types";
import type { ChatNotice, SessionCreateReceipt } from "../chat-interface-types";

// ChatPanel 等待创建回执最多 15 秒。收到回执后重新计时，给投影同步和在途直发独立的等待时间。
const PENDING_SEND_TIMEOUT_MS = 20_000;
const ACTIVE_SESSION_TIMEOUT_MS = 10_000;

/** 仅归还正文提交的用户文本，隐藏的场景提示和上下文不得进入输入框。 */
interface UndispatchedDraft {
  scopeKey?: string;
  text: string;
  targetSessionId?: string;
  hidden: ContentBlock[];
}

/** 待会话就绪的缓存提交：内容块 + 这次提交的意图（直发 / 入队）。 */
interface PendingSend {
  blocks: ContentBlock[];
  hidden: ContentBlock[];
  /** 用户原始草稿正文（入队时随请求带上，供取回回填） */
  draftText: string;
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
  /** 懒创建允许 ACP 会话换代，但不能跨实例或业务上下文补发。 */
  pendingScopeKey?: string;
  /** 正文补发与首次点击共用只读、初始化和投影归属限制。 */
  pendingEnabled?: boolean;
  /** 原版输入岛允许宿主只提供 Chat Doc，无需等待可选的 Session Doc。 */
  composerEnabled?: boolean;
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
  onSendPrompt: (contentBlocks: ContentBlock[]) => Promise<void>;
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
  pendingScopeKey,
  pendingEnabled = true,
  composerEnabled = true,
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
  const [unsent, setUnsent] = useState<UndispatchedDraft[]>([]);
  const matchesSession = (item: UndispatchedDraft) =>
    item.scopeKey === pendingScopeKey && (!item.targetSessionId || item.targetSessionId === activeSessionId);
  const draft =
    unsent.find(matchesSession) ??
    (!activeSessionId ? unsent.find((item) => item.scopeKey === pendingScopeKey) : undefined);
  const canRestore = pendingEnabled && draft && matchesSession(draft);
  const dismissDraft = () => setUnsent((current) => current.filter((item) => item !== draft));
  // 只监听输入岛本身的重提。正文按钮、OpenUI 和其他会话不能消费取回草稿的隐藏块。
  const editingRef = useRef<UndispatchedDraft | null>(null);
  const clearDraftRef = useRef<(() => void) | null>(null);
  const onDraftReplace = useCallback(() => {
    const editing = editingRef.current;
    if (!editing) return;
    editingRef.current = null;
    setUnsent((current) => [...current, editing]);
  }, []);
  const onDraftChange = useCallback((text: string) => {
    const editing = editingRef.current;
    if (!editing) return;
    if (!text.trim()) editingRef.current = null;
    else editing.text = text;
  }, []);
  const takeDraft = (restore: (text: string) => void) => {
    if (!draft || !canRestore) return;
    editingRef.current = {
      ...draft,
      targetSessionId: activeSessionId || undefined,
      hidden: [...(editingRef.current?.hidden ?? []), ...draft.hidden],
    };
    restore(draft.text);
    dismissDraft();
  };

  // 场景提示词是否已注入（仅首条消息）
  const scenePromptUsedRef = useRef(false);
  // 缓存用户首次发送的 prompt，等 activeSessionId 就绪后自动发送
  const pendingSendRef = useRef<PendingSend | null>(null);
  // 已绑定会话的普通直发不再占用懒创建槽，否则切走后新会话的首条消息会被当作重复提交。
  const waitingDirectRef = useRef<{ scopeKey?: string; sessionId: string; blocks: ContentBlock[] }[]>([]);
  const pendingSendTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 直发在途标记：同步置位，覆盖 `isLoading` 投影更新前的重复提交（例如快速双击 OpenUI 按钮）。
  // 只约束直发；入队路径不受影响。
  const directSendInFlightRef = useRef(false);
  // 在途直发结束时只唤醒一次渲染，补发由最新提交的 effect 决定，Promise 不持有旧发送入口。
  const [, wakePendingSend] = useReducer((version: number) => version + 1, 0);
  const sendDirect = useCallback(
    async (blocks: ContentBlock[]) => {
      directSendInFlightRef.current = true;
      try {
        await onSendPrompt(blocks);
      } catch (error) {
        console.error("[ChatInterface] Failed to send prompt:", error);
        onNotice?.({ level: "error", message: sendPromptFailedMessage });
      } finally {
        directSendInFlightRef.current = false;
        if (pendingSendRef.current || waitingDirectRef.current.length) wakePendingSend();
      }
    },
    [onSendPrompt, onNotice, sendPromptFailedMessage],
  );

  const stopPendingTimer = useCallback(() => {
    if (pendingSendTimerRef.current !== null) {
      clearTimeout(pendingSendTimerRef.current);
      pendingSendTimerRef.current = null;
    }
  }, []);

  const clearPendingSend = useCallback(() => {
    pendingSendRef.current = null;
    stopPendingTimer();
  }, [stopPendingTimer]);

  // 图片准备可能跨越多次会话切换，恢复提交只能留在发起时的可写会话。
  const scope = useMemo(
    () => ({ pendingScopeKey, activeSessionId, pendingEnabled }),
    [pendingScopeKey, activeSessionId, pendingEnabled],
  );
  const committed = useRef<typeof scope | null>(null);
  useLayoutEffect(() => {
    committed.current = scope;
    return () => {
      committed.current = null;
    };
  }, [scope]);

  useLayoutEffect(
    () => () => {
      clearPendingSend();
      waitingDirectRef.current = [];
    },
    [clearPendingSend],
  );
  useLayoutEffect(() => {
    waitingDirectRef.current = waitingDirectRef.current.filter((item) => item.scopeKey === pendingScopeKey);
  }, [pendingScopeKey]);
  useLayoutEffect(() => {
    const pending = pendingSendRef.current;
    if (pending?.requireCreateReceipt && pending.scopeKey !== pendingScopeKey) clearPendingSend();
    if (unsent.some((item) => item.scopeKey !== pendingScopeKey)) {
      setUnsent((current) => current.filter((item) => item.scopeKey === pendingScopeKey));
    }
    const editing = editingRef.current;
    if (!editing) return;
    if (
      editing.scopeKey !== pendingScopeKey ||
      !pendingEnabled ||
      (editing.targetSessionId && editing.targetSessionId !== activeSessionId)
    ) {
      editingRef.current = null;
      clearDraftRef.current?.();
      if (editing.scopeKey === pendingScopeKey) setUnsent((current) => [...current, editing]);
    } else if (activeSessionId) {
      editing.targetSessionId = activeSessionId;
    }
  }, [pendingScopeKey, activeSessionId, pendingEnabled, clearPendingSend, unsent]);

  // 仅在已提交的权限和会话投影下消费缓存。其他标签页也会改变活跃会话。
  useLayoutEffect(() => {
    if (!activeSessionId) return;
    const pending = pendingSendRef.current;
    if (pending && !pending.requireCreateReceipt) {
      clearPendingSend();
      if (pending.enqueue) {
        onEnqueuePrompt?.(pending.blocks, pending.draftText);
      } else {
        waitingDirectRef.current.push({
          scopeKey: pendingScopeKey,
          sessionId: activeSessionId,
          blocks: pending.blocks,
        });
      }
    }
    if (composerEnabled && !directSendInFlightRef.current && waitingDirectRef.current.length) {
      const waiting = waitingDirectRef.current;
      const index = waiting.findIndex((item) => item.sessionId === activeSessionId);
      if (index >= 0) {
        const [ready] = waiting.splice(index, 1);
        void sendDirect(ready.blocks);
      }
    }
    if (
      !pending?.requireCreateReceipt ||
      !pendingEnabled ||
      pending.scopeKey !== pendingScopeKey ||
      activeSessionId !== pending.createdSessionId
    )
      return;
    if (pending.enqueue) {
      clearPendingSend();
      onEnqueuePrompt?.(pending.blocks, pending.draftText);
      return;
    }
    if (directSendInFlightRef.current) return;
    clearPendingSend();
    void sendDirect(pending.blocks);
  });

  const submit = useCallback(
    async (message: ChatInputMessage, options?: { requireCreateReceipt?: boolean; composer?: boolean }) => {
      const restored = options?.composer ? editingRef.current : null;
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

      // 图片保持 ContentBlock 顺序；单张失败不阻塞其余正文与附件引用。
      for (const image of images) {
        try {
          contentBlocks.push(await prepareImageContent(image, compressImage));
        } catch (error) {
          if (restored && committed.current && committed.current.pendingScopeKey === restored.scopeKey) {
            setUnsent((current) => [...current, restored]);
          }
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

      if (
        restored &&
        (committed.current !== scope ||
          !scope.pendingEnabled ||
          restored.scopeKey !== pendingScopeKey ||
          (restored.targetSessionId && restored.targetSessionId !== activeSessionId))
      ) {
        if (committed.current && committed.current.pendingScopeKey === restored.scopeKey) {
          setUnsent((current) => [...current, restored]);
        }
        return;
      }
      // 被同步守卫拒绝的提交不能提前取走下一条消息的上下文。
      if (!activeSessionId ? pendingSendRef.current : !enqueueIntent && directSendInFlightRef.current) {
        if (restored) setUnsent((current) => [...current, restored]);
        return;
      }
      const hidden = [...(restored?.hidden ?? [])];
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
          blocks,
          hidden,
          draftText,
          enqueue: enqueueIntent,
          requireCreateReceipt: Boolean(options?.requireCreateReceipt || restored),
          scopeKey: pendingScopeKey,
        };
        pendingSendRef.current = pending;
        const recover = () => {
          if (pendingSendRef.current !== pending) return;
          clearPendingSend();
          if (pending.requireCreateReceipt) {
            const item = {
              text: message.text,
              targetSessionId: pending.createdSessionId,
              hidden: pending.hidden,
              scopeKey: pending.scopeKey,
            };
            setUnsent((current) => [...current, item]);
          }
        };
        pendingSendTimerRef.current = setTimeout(
          recover,
          pending.requireCreateReceipt ? PENDING_SEND_TIMEOUT_MS : ACTIVE_SESSION_TIMEOUT_MS,
        );
        try {
          const receipt = await onCreateSession();
          if (!pending.requireCreateReceipt || pendingSendRef.current !== pending) return;
          if (!receipt) {
            recover();
            return;
          }
          stopPendingTimer();
          pendingSendTimerRef.current = setTimeout(recover, PENDING_SEND_TIMEOUT_MS);
          pending.createdSessionId = receipt;
          wakePendingSend();
        } catch (err) {
          if (pendingSendRef.current !== pending) return;
          console.error("[ChatInterface] Failed to create session:", err);
          recover();
          if (!pending.requireCreateReceipt) onNotice?.({ level: "error", message: sessionCreateFailedMessage });
        }
        return;
      }

      // 入队：把这条提交挂到待发送队列，当前执行不被打断（派发由队列区的单发/全发决定）。
      // 队列区自身承载失败提示与重试入口，此处不重复提示。
      if (enqueueIntent) {
        onEnqueuePrompt?.(blocks, draftText);
        return;
      }

      await sendDirect(blocks);
    },
    [
      isLoading,
      scope,
      sendDirect,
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
      stopPendingTimer,
    ],
  );
  return { submit, draft, dismissDraft, canRestore, takeDraft, onDraftChange, onDraftReplace, clearDraftRef };
}
