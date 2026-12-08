import { FileTreeInputDialog } from "@fenix/ui-components/components/file-tree-input-dialog";
import { NS } from "@fenix/web-runtime/i18n/namespace";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { MACHINE_NS } from "../i18n/namespace";
import type { useFileTreeOperations } from "./use-file-tree-operations";

const MAX_FILE_NAME_BYTES = 255;

/** UTF-8 字节上限与服务端 NAME_MAX 契约一致。 */
export function getFileTreeNameByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/** 文件名必须为单个 basename，不允许目录分隔符或特殊目录标识。 */
export function isValidFileTreeBasename(value: string): boolean {
  const trimmed = value.trim();
  return (
    !!trimmed &&
    !trimmed.includes("\0") &&
    !trimmed.includes("/") &&
    trimmed !== "." &&
    trimmed !== ".." &&
    getFileTreeNameByteLength(value) <= MAX_FILE_NAME_BYTES
  );
}

type InputKind = "rename" | "newFile" | "newFolder";
interface InputState {
  kind: InputKind;
  path: string;
  value: string;
  error?: string;
  onCreated?: (path: string) => void;
}

/** 编排新建和重命名使用的名称输入弹窗。 */
export function useFileTreeInputDialog(
  operations: ReturnType<typeof useFileTreeOperations>,
  closeContextMenu: () => void,
) {
  const { t } = useTranslation(MACHINE_NS);
  const { t: tUi } = useTranslation(NS.UI_COMPONENTS);
  const [input, setInput] = useState<InputState | null>(null);
  const restoreFocus = useRef<(() => void) | undefined>(undefined);
  const texts = {
    rename: { title: t("fileTree.dialog.renameTitle"), description: t("fileTree.dialog.renameDescription") },
    newFile: { title: t("fileTree.dialog.newFileTitle"), description: t("fileTree.dialog.newFileDescription") },
    newFolder: { title: t("fileTree.dialog.newFolderTitle"), description: t("fileTree.dialog.newFolderDescription") },
  };
  function open(
    kind: InputKind,
    path: string,
    value = "",
    callbacks?: { onCreated?: (path: string) => void; onClosed?: () => void },
  ) {
    if (operations.busy) return;
    restoreFocus.current = callbacks?.onClosed;
    setInput({ kind, path, value, onCreated: callbacks?.onCreated });
    closeContextMenu();
  }
  async function submit() {
    if (!input || operations.busy) return;
    if (!isValidFileTreeBasename(input.value)) {
      const error =
        getFileTreeNameByteLength(input.value) > MAX_FILE_NAME_BYTES
          ? t("fileTree.dialog.nameTooLong")
          : t("fileTree.dialog.invalidName");
      setInput({ ...input, error });
      return;
    }
    if (input.kind === "rename") {
      const parent = input.path.includes("/") ? input.path.slice(0, input.path.lastIndexOf("/")) : "";
      const destination = parent ? `${parent}/${input.value}` : input.value;
      if (await operations.renamePath(input.path, destination)) setInput(null);
      return;
    }
    const path = input.path ? `${input.path}/${input.value}` : input.value;
    if (await operations.createPath(path, input.kind === "newFolder")) {
      setInput(null);
      input.onCreated?.(path);
    }
  }
  const text = input ? texts[input.kind] : null;
  return {
    open,
    openFolder: (parent: string, callbacks?: { onCreated?: (path: string) => void; onClosed?: () => void }) =>
      open("newFolder", parent, "", callbacks),
    dialog: (
      <FileTreeInputDialog
        open={input !== null}
        title={text?.title ?? ""}
        description={text?.description ?? ""}
        value={input?.value ?? ""}
        error={input?.error}
        submitting={operations.busy}
        confirmLabel={t("fileTree.dialog.confirm")}
        cancelLabel={tUi("confirmDialog.cancel")}
        onValueChange={(value) => setInput((current) => (current ? { ...current, value, error: undefined } : null))}
        onOpenChange={(opened) => {
          if (!opened && !operations.busy) setInput(null);
        }}
        onCloseAutoFocus={(event) => {
          if (!restoreFocus.current) return;
          event.preventDefault();
          restoreFocus.current();
          restoreFocus.current = undefined;
        }}
        onSubmit={() => {
          void submit();
        }}
      />
    ),
  };
}
