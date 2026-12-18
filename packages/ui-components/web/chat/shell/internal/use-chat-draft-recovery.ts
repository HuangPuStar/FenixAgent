import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { DraftEditor } from "../../composer/composer-state";
import type { ChatInputMessage, ContentBlock } from "../../types";

/** 取回时只编辑用户原文，场景和上下文块始终留在外壳。 */
interface BodyDraft {
  kind: "body";
  scopeKey?: string;
  targetSessionId?: string;
  text: string;
  hidden: ContentBlock[];
}

/** 输入岛和 OpenUI 的待发消息可能含图片、引用和附件，只允许整条重试。 */
export interface InterruptedSend {
  kind: "direct";
  instanceKey?: string;
  scopeKey?: string;
  targetSessionId: string;
  blocks: ContentBlock[];
}

/** 图片未完成准备或提交被拦截时，整条输入仍可按原参数重新准备。 */
interface InterruptedInput {
  kind: "input";
  scopeKey?: string;
  targetSessionId?: string;
  message: ChatInputMessage;
  hidden: ContentBlock[];
}

type Recovery = BodyDraft | InterruptedSend | InterruptedInput;

/** 只有本次追加的正文随会话撤回，原有输入保留在输入岛。 */
interface Editing {
  draft: BodyDraft;
  original: string;
  start: number;
}

/** 仅在同一个实例内保存恢复项。业务上下文切换时保留原归属，切回后由用户决定是否发送。 */
export function useChatDraftRecovery(
  instanceKey: string | undefined,
  scopeKey: string | undefined,
  activeSessionId: string | null,
  composerEnabled: boolean,
) {
  const [unsent, setUnsent] = useState<Recovery[]>([]);
  const instance = useRef(instanceKey);
  const editing = useRef<Editing | null>(null);
  const composerRef = useRef<DraftEditor | null>(null);
  const recover = useCallback((item: Recovery) => setUnsent((current) => [...current, item]), []);
  const recoverInput = useCallback(
    (message: ChatInputMessage, hidden: ContentBlock[], scopeKey?: string, targetSessionId?: string) => {
      // 仅纯文本可回填。包含图片、附件或隐藏引用时须整条重试，避免混入下一次编辑。
      if (message.images?.length || message.attachments?.length || message.quoteContext || message.mcps?.length) {
        recover({ kind: "input", message, hidden, scopeKey, targetSessionId });
      } else {
        recover({ kind: "body", text: message.text, hidden, scopeKey, targetSessionId });
      }
    },
    [recover],
  );
  const matchesSession = (item: Recovery) =>
    item.scopeKey === scopeKey && (!item.targetSessionId || item.targetSessionId === activeSessionId);
  const draft =
    unsent.find(matchesSession) ??
    (!activeSessionId ? unsent.find((item) => item.kind === "body" && item.scopeKey === scopeKey) : undefined);
  const canRestore = Boolean(draft && matchesSession(draft) && composerEnabled);
  const dismissDraft = () => setUnsent((current) => current.filter((item) => item !== draft));

  const takeDraft = (restore: (text: string) => void) => {
    if (draft?.kind !== "body" || !canRestore || !composerRef.current) return;
    const prior = editing.current;
    const original = prior?.original ?? composerRef.current.readText();
    const base = original.replace(/\n+$/, "");
    // 程序化追加不属于用户编辑。连续取回沿用第一次的边界，不依据旧光标重新推断。
    const start = prior?.start ?? (base.trim() ? base.length + 1 : 0);
    editing.current = null;
    restore(draft.text);
    editing.current = {
      original,
      start,
      draft: {
        ...draft,
        text: composerRef.current.readText().slice(start),
        targetSessionId: activeSessionId || undefined,
        hidden: [...(prior?.draft.hidden ?? []), ...draft.hidden],
      },
    };
    dismissDraft();
  };

  const onDraftChange = useCallback((text: string) => {
    const item = editing.current;
    if (!item) return;
    if (!text.trim()) {
      editing.current = null;
      return;
    }
    if (!item.start) {
      item.draft.text = text;
      return;
    }
    const prefix = item.original.slice(0, item.start - 1);
    if (text.trimEnd() === prefix.trimEnd()) {
      editing.current = null;
      return;
    }
    const suffix = item.draft.text;
    const split = text.length - suffix.length - 1;
    const prefixUnchanged = text.startsWith(`${prefix}\n`);
    // 在分隔符前后插入一整行可能产生相同字符串，光标位置标识编辑发生在哪一侧。
    const caret = composerRef.current?.caret();
    if (
      text.endsWith(`\n${suffix}`) &&
      (!prefixUnchanged || (split >= item.start && caret !== undefined && caret <= split))
    ) {
      item.original = text.slice(0, split);
      item.start = split + 1;
    } else if (prefixUnchanged) {
      item.draft.text = text.slice(item.start);
    } else {
      // 跨分隔符改写后无法安全拆分，将编辑结果整体留给原会话。
      item.original = "";
      item.start = 0;
      item.draft.text = text;
    }
  }, []);

  const onDraftReplace = useCallback(() => {
    const item = editing.current;
    if (!item) return;
    editing.current = null;
    recover({ ...item.draft, text: composerRef.current?.readText() ?? item.draft.text });
  }, [recover]);

  useLayoutEffect(() => {
    const changedInstance = instance.current !== instanceKey;
    if (changedInstance) {
      instance.current = instanceKey;
      setUnsent([]);
    }
    const item = editing.current;
    if (!item) return;
    const { draft } = item;
    if (
      changedInstance ||
      draft.scopeKey !== scopeKey ||
      !composerEnabled ||
      (draft.targetSessionId && draft.targetSessionId !== activeSessionId)
    ) {
      editing.current = null;
      const composer = composerRef.current;
      const text =
        composer?.retract(changedInstance ? "" : item.original, item.start) ??
        (item.start ? `${item.original.slice(0, item.start - 1)}\n${draft.text}` : draft.text);
      if (!changedInstance && text.trim()) recover({ ...draft, text });
    } else if (activeSessionId) {
      draft.targetSessionId = activeSessionId;
    }
  }, [instanceKey, scopeKey, activeSessionId, composerEnabled, recover]);

  return {
    draft,
    dismissDraft,
    canRestore,
    takeDraft,
    onDraftChange,
    onDraftReplace,
    composerRef,
    recover,
    recoverInput,
    editing,
    hasOtherDraft: unsent.some((item) => item.kind !== "body" && !matchesSession(item)),
  };
}
