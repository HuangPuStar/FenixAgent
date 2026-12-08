import {
  findFileNode,
  type ParsedFileNode,
  splitFileTreeSections,
} from "@fenix/ui-components/components/file-tree-model";
import { cn } from "@fenix/ui-components/lib/cn";
import { Button } from "@fenix/ui-components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@fenix/ui-components/ui/dialog";
import { NS } from "@fenix/web-runtime/i18n/namespace";
import { ChevronRight, Folder, FolderInput, FolderPlus, Layers, Loader2 } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { MACHINE_NS } from "../i18n/namespace";
import { planWorkspaceFileMoves } from "../lib/workspace-file-operations";

interface FileTreeMoveDialogProps {
  initialPaths: string[];
  initialDirectory: string;
  tree: ParsedFileNode[];
  submitting: boolean;
  refreshing: boolean;
  stale: boolean;
  onClose: () => void;
  onRetry: () => void;
  onMove: (paths: string[], directory: string, onPartialMove: (failedPaths: string[]) => void) => Promise<boolean>;
  onCreateFolder: (directory: string, callbacks: { onCreated: (path: string) => void; onClosed: () => void }) => void;
}

/** 从当前工作区快照浏览目标目录，确认后交由文件操作层执行。 */
export function FileTreeMoveDialog({
  initialPaths,
  initialDirectory,
  tree,
  submitting,
  refreshing,
  stale,
  onClose,
  onRetry,
  onMove,
  onCreateFolder,
}: FileTreeMoveDialogProps) {
  const { t } = useTranslation(MACHINE_NS);
  const { t: tUi } = useTranslation(NS.UI_COMPONENTS);
  const [paths, setPaths] = useState(initialPaths);
  const [directory, setDirectory] = useState(initialDirectory);
  const listRef = useRef<HTMLDivElement>(null);
  const focusList = useRef(false);
  const place = directory === "user" || directory.startsWith("user/") ? "user" : "";
  const places = [
    { path: "", name: tUi("fileTree.workspace"), icon: Layers },
    { path: "user", name: tUi("fileTree.user"), icon: Folder },
  ];
  const segments = directory === "" ? [] : directory.split("/");
  const crumbs = [
    { path: place, name: tUi(place === "user" ? "fileTree.user" : "fileTree.workspace") },
    ...segments.slice(place ? 1 : 0).map((name, index) => ({
      name,
      path: segments.slice(0, index + (place ? 2 : 1)).join("/"),
    })),
  ];
  const current = directory ? findFileNode(tree, directory) : null;
  const children = directory === "" ? splitFileTreeSections(tree).workspace : (current?.children ?? []);
  const folders = children.filter((node) => node.isDir);
  const destination = crumbs.map((item) => item.name).join(" / ");
  const plan = planWorkspaceFileMoves(paths, directory, tree);
  const failure = plan.moves.length ? undefined : plan.failed[0]?.reason;
  const waitingForDirectory = refreshing && failure === "invalid-target";
  const alreadyHere = !plan.moves.length && !plan.failed.length;
  const errors = {
    "invalid-target": t("fileTree.moveInvalidTarget"),
    "protected-root": t("fileTree.moveProtectedRoot"),
    "missing-source": t("fileTree.moveMissingSource"),
    descendant: t("fileTree.moveIntoSelf"),
    conflict: t("fileTree.moveDialog.conflict"),
  };
  const names = paths.map((path) => path.slice(path.lastIndexOf("/") + 1));
  const count =
    paths.length === 1
      ? t("fileTree.moveDialog.selectedOne", { count: paths.length })
      : t("fileTree.moveDialog.selectedMany", { count: paths.length });

  // 进入目录会替换列表按钮，焦点跟随新列表，方便继续用键盘浏览。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 路径改变后需要滚动并聚焦更新后的列表。
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || !focusList.current) return;
    focusList.current = false;
    list.scrollTop = 0;
    (list.querySelector("button") ?? list).focus({ preventScroll: true });
  }, [directory]);

  function navigate(next: string, moveFocus = true) {
    if (next === directory) return;
    focusList.current = moveFocus;
    if (!moveFocus && listRef.current) listRef.current.scrollTop = 0;
    setDirectory(next);
  }

  async function submit() {
    if (submitting || stale || !plan.moves.length) return;
    if (await onMove(paths, directory, setPaths)) onClose();
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !submitting && onClose()}>
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-160"
      >
        <DialogHeader className="flex-row items-center gap-3 border-b border-border-subtle px-5 py-4 text-left">
          <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-brand/10 text-brand">
            <FolderInput className="size-5" aria-hidden />
          </span>
          <div className="min-w-0 space-y-1">
            <DialogTitle>{t("fileTree.moveDialog.title")}</DialogTitle>
            <DialogDescription className="truncate" title={names.join(t("fileTree.moveDialog.nameSeparator"))}>
              {count}
              <span aria-hidden="true"> · </span>
              {names.slice(0, 2).join(t("fileTree.moveDialog.nameSeparator"))}
              {names.length > 2 && "…"}
            </DialogDescription>
          </div>
        </DialogHeader>

        <div className="flex min-h-0 flex-col sm:h-72 sm:flex-row">
          <nav
            aria-label={t("fileTree.moveDialog.locations")}
            className="flex shrink-0 gap-1 border-b border-border-subtle bg-surface-2 px-2 py-2 sm:w-36 sm:flex-col sm:border-e sm:border-b-0"
          >
            <span className="hidden px-2 py-1 text-xs text-text-secondary sm:block">
              {t("fileTree.moveDialog.locations")}
            </span>
            {places.map(({ path, name, icon: Icon }) => (
              <Button
                key={path}
                type="button"
                variant="ghost"
                className={cn("justify-start", place === path && "bg-brand/10 text-brand")}
                aria-current={place === path ? "location" : undefined}
                onClick={() => navigate(path, false)}
                disabled={submitting}
              >
                <Icon className="size-4" aria-hidden />
                {name}
              </Button>
            ))}
          </nav>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="flex min-h-11 shrink-0 items-center gap-2 border-b border-border-subtle px-3">
              <nav
                aria-label={t("fileTree.moveDialog.currentPath")}
                className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto"
              >
                {crumbs.map((crumb, index) => (
                  <div key={crumb.path} className="flex shrink-0 items-center gap-0.5">
                    {index > 0 && <ChevronRight className="size-3.5 text-text-muted" aria-hidden />}
                    {crumb.path === directory ? (
                      <span
                        className="max-w-52 truncate px-2 text-sm font-medium"
                        aria-current="page"
                        title={crumb.name}
                      >
                        {crumb.name}
                      </span>
                    ) : (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="max-w-52"
                        onClick={() => navigate(crumb.path)}
                        disabled={submitting}
                      >
                        <span className="truncate" title={crumb.name}>
                          {crumb.name}
                        </span>
                      </Button>
                    )}
                  </div>
                ))}
              </nav>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="shrink-0 text-brand"
                disabled={submitting || stale || failure === "invalid-target" || failure === "descendant"}
                onClick={(event) => {
                  const button = event.currentTarget;
                  onCreateFolder(directory, {
                    onCreated: navigate,
                    onClosed: () => {
                      if (button.isConnected)
                        (button.disabled ? listRef.current : button)?.focus({ preventScroll: true });
                    },
                  });
                }}
              >
                <FolderPlus className="size-4" aria-hidden />
                {tUi("fileTree.contextMenu.newFolder")}
              </Button>
            </div>
            <div
              ref={listRef}
              role="group"
              aria-label={t("fileTree.moveDialog.folders")}
              tabIndex={-1}
              className="min-h-24 flex-1 overflow-y-auto px-2 py-2"
            >
              {stale ? (
                <div
                  className="grid place-items-center gap-2 p-4 text-center text-sm text-text-secondary"
                  role="status"
                >
                  {tUi("fileTree.staleBanner")}
                  <Button type="button" variant="outline" size="sm" onClick={onRetry} disabled={submitting}>
                    {tUi("fileTree.retry")}
                  </Button>
                </div>
              ) : waitingForDirectory ? (
                <div className="flex items-center justify-center gap-2 p-4 text-sm text-text-secondary" role="status">
                  <Loader2 className="size-4 animate-spin" aria-hidden />
                  {tUi("tree.loading")}
                </div>
              ) : folders.length ? (
                folders.map((folder) => (
                  <Button
                    key={folder.path}
                    type="button"
                    variant="ghost"
                    className="flex w-full justify-start px-2"
                    onClick={() => navigate(folder.path)}
                    disabled={submitting}
                  >
                    <Folder className="size-4 text-text-secondary" aria-hidden />
                    <span className="truncate" title={folder.name}>
                      {folder.name}
                    </span>
                    <ChevronRight className="ms-auto size-3.5 text-text-muted" aria-hidden />
                  </Button>
                ))
              ) : (
                <p className="p-4 text-center text-sm text-text-secondary">
                  {current || !directory ? t("fileTree.moveDialog.empty") : t("fileTree.moveInvalidTarget")}
                </p>
              )}
            </div>
          </div>
        </div>

        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-border-subtle px-5 py-4">
          <div className="min-w-0 flex-1 space-y-1" aria-live="polite">
            <p className="text-xs text-text-secondary">{t("fileTree.moveDialog.destination")}</p>
            <p className="line-clamp-2 break-all text-sm font-medium" title={destination}>
              {destination}
            </p>
            {failure && !waitingForDirectory && <p className="text-xs text-destructive">{errors[failure]}</p>}
          </div>
          <div className="ms-auto flex shrink-0 gap-2">
            <Button type="button" variant="outline" disabled={submitting} onClick={onClose}>
              {tUi("confirmDialog.cancel")}
            </Button>
            <Button type="button" disabled={submitting || stale || !plan.moves.length} onClick={() => void submit()}>
              {submitting && <Loader2 className="size-4 animate-spin" aria-hidden />}
              {alreadyHere ? t("fileTree.moveDialog.alreadyHere") : t("fileTree.moveDialog.confirm")}
            </Button>
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
