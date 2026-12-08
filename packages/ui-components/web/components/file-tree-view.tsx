/**
 * 文件树视图（从 apps/web 的 `agent-panel/file-tree-view.tsx` 复制并纯化）。
 *
 * 这是一个**纯展示**组件：不碰任何文件 API、不订阅事件，所有远端操作由调用方通过回调注入
 * （源实现的对应容器是宿主的 `FileTreeTab`，依赖 fs API 与 WebSocket 事件，未随包迁移）。
 * 需要 `FileTreeInputDialog` 配合的「新建/重命名/移动」弹窗同样由调用方编排。
 *
 * 纯化取舍：
 * 1. 源实现用 `envId`（宿主环境标识）作为「能否改动远端」的开关，本包改为语义化的
 *    `canMutate`；`envId` 属宿主概念，不应进入公共契约。
 * 2. 未迁移源接口里的 `isDirectory` 与 `onOpen`：在该视图内没有任何使用点（死 props）。
 * 3. i18n 从宿主的 `NS.COMPONENTS` / `NS.AGENT_PANEL` 改为包内 `UI_COMPONENTS_NS`；
 *    面板标题原先取 agent-panel 命名空间的 `tabFiles`，本包改用 `fileTree.title`。
 * 4. 右键菜单与 Arborist 拆成独立模块（`file-tree-context-menu` / `file-tree-arborist`）。
 *
 * 字号：本视图连同 `file-tree-arborist` / `file-tree-context-menu` 整体取 `text-sm`(14px)，
 * 是原先 `text-xs`(12px) 的相邻上一档，小按钮原来的 `text-3xs`(10px) 随之取 `text-xs`。
 * 尺寸只写在工具类里：本包伴随 CSS（`file-tree-*.css`）不包 `@layer`、优先级高于 `@layer utilities`，
 * 一旦把 font-size 落回那些文件，这里的工具类会被静默压过。
 *
 * **2026-09-28 补记**：图标尺寸原由伴随表的祖先选择器（`.file-tree-panel__actions svg` 14px、
 * `.file-tree-search > svg` / `.file-tree-search button svg` 13px、`.file-tree-section-upload-button svg`
 * 16px、`.file-tree-view-feedback > svg` 24px）声明——这与「尺寸只写在工具类里」的口径相悖，且那些取值
 * 都能被刻度类精确复现（1 档 = 4px）。按同日裁定逐条撤回图标元素自身的 `size-*`，伴随表里的对应声明删除；
 * 图标全部由本文件的 JSX 直接渲染，`className` 槽就在元素上，无需选择器（FCP-WEB-02 的成因随之消失）。
 * 第三批同址撤回反馈主图标的 `opacity: 0.65`（`opacity-65`），`.file-tree-view-feedback > svg` 整条删除。
 */

import { Folder, FolderInput, FolderPlus, Loader2, RefreshCw, Search, Upload, X } from "lucide-react";
import type { ChangeEvent, DragEvent, MouseEvent, ReactNode, RefObject } from "react";
import { useTranslation } from "react-i18next";

import { ConfirmDialog } from "../config/ConfirmDialog";
import { UI_COMPONENTS_NS } from "../i18n/namespace";
import { cn } from "../lib/cn";
import { Progress } from "../ui/progress";
import { Spinner } from "../ui/spinner";
import { FileTreeArborist, type FileTreeInteractionProps } from "./file-tree-arborist";
import type { FileTreeContextMenuState, FileTreeDownloadState } from "./file-tree-context-menu";
import { FileTreeContextMenu } from "./file-tree-context-menu";
import type { ParsedFileNode } from "./file-tree-model";
import "./file-tree-view.css";

/**
 * 面板标题栏按钮样式（原 `.file-tree-panel__actions button` 及其 `:hover` / `:focus-visible`
 * / `:disabled` 规则）：26px 方块，图标 14px（`size-3.5`，写在各图标元素上；原由伴随表的
 * `.file-tree-panel__actions svg` 声明，2026-09-28 撤回）。
 */
const PANEL_ACTION_CLASS =
  "inline-grid size-6.5 place-items-center rounded-sm text-text-muted hover:bg-surface-2 hover:text-text-primary focus-visible:bg-surface-2 focus-visible:text-text-primary disabled:opacity-[0.45]";

/**
 * 分区标题（工作区 / 我的文件）公共样式，两者只有文字色与右内边距不同。
 *
 * 原规则里的 `font-family: inherit` 未翻译：font-family 本就是继承属性，没有宿主覆盖时该声明是空操作。
 */
const SECTION_HEADING_CLASS =
  "flex h-8 min-w-0 shrink-0 items-center gap-1.5 ps-5 text-sm font-semibold normal-case tracking-normal";

export interface FileTreeViewProps extends FileTreeInteractionProps {
  /** 首屏或刷新中；影响刷新按钮转圈与空态展示。 */
  loading: boolean;
  /** 上次拉取失败但仍在自动重连：显示可重试的横幅而不是空态。 */
  stale: boolean;
  uploading: boolean;
  /** 当前整次上传的字节进度，保存阶段仍等待服务端确认。 */
  uploadProgress?: number;
  uploadSaving?: boolean;
  /** 仅上传正文可取消时提供，进入保存阶段后撤回。 */
  onCancelUpload?: () => void;
  /** 进度条归属分区：树容器按上传落点换算后传入，未提供时按工作区展示。 */
  uploadSection?: "workspace" | "user";
  dragOver: boolean;
  searchQuery: string;
  /** 归一化（去空白 / 小写）后的搜索词；非空时走搜索结果分支。 */
  normalizedSearch: string;
  /** 搜索词非空时是否命中结果。 */
  hasSearchResults: boolean;
  /** 数据变化时递增，用于强制 Arborist 重建。 */
  treeVersion: number;
  showTree: boolean;
  workspaceHasNodes: boolean;
  userHasNodes: boolean;
  expandedIds: string[];
  contextMenu: FileTreeContextMenuState | null;
  deleteConfirm: { paths: string[]; name: string } | null;
  deleting: boolean;
  download: FileTreeDownloadState | null;
  fileInputRef: RefObject<HTMLInputElement | null>;
  folderInputRef: RefObject<HTMLInputElement | null>;
  workspaceNodes: ParsedFileNode[];
  userNodes: ParsedFileNode[];
  /** false 时禁用全部改动远端文件的操作（源实现以「有无 envId」表达）。 */
  canMutate?: boolean;
  /**
   * 追加在面板标题栏动作区末尾的额外控件。视图本身不定义这些控件的语义（它只负责把位置让出来），
   * 由消费方决定内容——例如 `@fenix/resource-machine` 的浮动/固定布局切换。
   */
  headerActions?: ReactNode;
  onClearSelection: () => void;
  onToggle: (nodeId: string, expanded: boolean) => void;
  onSearchChange: (query: string) => void;
  onRefresh: () => void;
  onUploadClick: (targetDir?: string) => void;
  onFolderUploadClick: (targetDir?: string) => void;
  onDrop: (event: DragEvent<HTMLDivElement>, targetDir?: string) => void;
  onFileInputChange: (event: ChangeEvent<HTMLInputElement>) => void;
  onFolderInputChange: (event: ChangeEvent<HTMLInputElement>) => void;
  onDragOver: (event: DragEvent<HTMLDivElement>) => void;
  onDragEnter: (event: DragEvent<HTMLDivElement>) => void;
  onDragLeave: (event: DragEvent<HTMLDivElement>) => void;
  onContextMenu: (event: MouseEvent<HTMLDivElement>) => void;
  onReference: () => void;
  onDownload: (path: string, isDir: boolean) => void;
  onRenameRequest: (path: string, name: string) => void;
  onMoveRequest: (path: string, paths: string[]) => void;
  onDeleteRequest: (path: string, name: string) => void;
  onNewFile: (parentPath: string) => void;
  onNewFolder: (parentPath: string) => void;
  onCloseDelete: () => void;
  onConfirmDelete: () => void;
}

/** VS Code 风格的文件浏览器：搜索框 + 工作区/我的文件双分区 + 右键菜单。 */
export function FileTreeView(props: FileTreeViewProps) {
  const { t } = useTranslation(UI_COMPONENTS_NS);
  const canMutate = props.canMutate ?? true;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden text-text-secondary">
      <div className="flex min-h-9.5 shrink-0 items-center justify-between ps-2.5 pe-1.5 text-sm text-text-primary [font-weight:650]">
        <span>{t("fileTree.title")}</span>
        <div data-slot="file-tree-panel-actions" className="file-tree-panel__actions flex items-center gap-px">
          <button
            type="button"
            className={PANEL_ACTION_CLASS}
            onClick={props.onRefresh}
            disabled={props.loading}
            title={t("fileTree.refresh")}
            aria-label={t("fileTree.refresh")}
          >
            <RefreshCw className={cn("size-3.5", props.loading && "animate-spin")} aria-hidden />
          </button>
          {props.headerActions}
          <input ref={props.fileInputRef} type="file" multiple hidden onChange={props.onFileInputChange} />
          <input
            ref={props.folderInputRef}
            type="file"
            multiple
            hidden
            onChange={props.onFolderInputChange}
            // @ts-expect-error webkitdirectory is supported by current desktop browsers.
            webkitdirectory=""
            directory=""
          />
        </div>
      </div>

      <label className="file-tree-search mx-2 mb-2 flex h-7.5 shrink-0 items-center gap-1.5 rounded-md bg-surface-2 px-2 text-text-muted focus-within:shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-brand)_32%,transparent)]">
        <Search className="size-3.25" aria-hidden />
        <input
          type="search"
          className="w-full min-w-0 border-0 bg-transparent text-sm text-text-primary outline-none"
          value={props.searchQuery}
          onChange={(event) => props.onSearchChange(event.target.value)}
          placeholder={t("fileTree.searchPlaceholder")}
          aria-label={t("fileTree.searchPlaceholder")}
        />
        {props.searchQuery && (
          <button type="button" onClick={() => props.onSearchChange("")} aria-label={t("fileTree.clearSearch")}>
            <X className="size-3.25" aria-hidden />
          </button>
        )}
      </label>

      <div
        data-slot="file-tree-sections"
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
        onDragOver={props.onDragOver}
        onDragEnter={props.onDragEnter}
        onDragLeave={props.onDragLeave}
        onDrop={(event) => {
          const node = (event.target as HTMLElement).closest<HTMLElement>("[data-node-id][data-is-dir='true']");
          const target =
            node?.dataset.nodeId ??
            (event.target as HTMLElement).closest<HTMLElement>("[data-upload-target]")?.dataset.uploadTarget;
          props.onDrop(event, target);
        }}
        onContextMenu={props.onContextMenu}
        onClick={(event) => {
          if (!(event.target as Element).closest("[data-tree-item],button,input")) props.onClearSelection();
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            props.onClearSelection();
          }
        }}
      >
        {props.dragOver && (
          <div className="pointer-events-none absolute inset-0 z-[3] grid place-items-center rounded-[var(--radius)] border border-dashed border-border-active bg-brand/10 text-sm text-brand">
            {t("fileTree.dropToUpload")}
          </div>
        )}
        {props.stale ? (
          <Feedback
            icon={<Loader2 className="size-6 animate-spin opacity-65" />}
            text={t("fileTree.staleBanner")}
            action={
              <button
                type="button"
                data-slot="file-tree-feedback-action"
                className="min-h-7 rounded-md border border-border-subtle bg-surface-1 px-2.5 text-xs text-text-secondary hover:border-[color-mix(in_srgb,var(--color-brand)_35%,var(--color-border-subtle))] hover:text-brand focus-visible:border-[color-mix(in_srgb,var(--color-brand)_35%,var(--color-border-subtle))] focus-visible:text-brand"
                onClick={props.onRefresh}
              >
                {t("fileTree.retry")}
              </button>
            }
          />
        ) : props.loading ? (
          <Feedback icon={<Loader2 className="size-6 animate-spin opacity-65" />} text={t("tree.loading")} />
        ) : props.normalizedSearch ? (
          props.hasSearchResults ? (
            <FileTreeSections {...props} />
          ) : (
            <Feedback icon={<Search className="size-6 opacity-65" />} text={t("fileTree.noSearchResults")} />
          )
        ) : (
          <FileTreeSections {...props} />
        )}
      </div>

      {props.contextMenu && (
        <FileTreeContextMenu
          state={props.contextMenu}
          canMutate={canMutate}
          download={props.download}
          onReference={props.onReference}
          onDownload={props.onDownload}
          onRenameRequest={props.onRenameRequest}
          onMoveRequest={props.onMoveRequest}
          onDeleteRequest={props.onDeleteRequest}
          onNewFile={props.onNewFile}
          onNewFolder={props.onNewFolder}
        />
      )}
      <ConfirmDialog
        open={!!props.deleteConfirm}
        onOpenChange={(open) => !open && !props.deleting && props.onCloseDelete()}
        title={t("fileTree.contextMenu.delete")}
        description={
          props.deleteConfirm
            ? t("fileTree.deleteConfirmation", {
                names: props.deleteConfirm.name,
                count: props.deleteConfirm.paths.length,
              })
            : ""
        }
        variant="destructive"
        onConfirm={props.onConfirmDelete}
        confirmLabel={t("fileTree.contextMenu.delete")}
        loading={props.deleting}
      />
    </div>
  );
}

/** 分区标题栏动作按钮：三个入口都只操作本分区根目录，落点由 `targetDir` 固定。 */
const SECTION_ACTION_CLASS =
  "file-tree-section-action-button inline-grid size-6.5 shrink-0 place-items-center rounded-sm text-brand hover:bg-transparent focus-visible:bg-transparent focus-visible:[outline:2px_solid_var(--color-surface-3)] focus-visible:-outline-offset-2 disabled:opacity-[0.45]";

function SectionActions(props: {
  targetDir: string;
  uploading: boolean;
  canMutate: boolean;
  onNewFolder: (parentPath: string) => void;
  onUploadClick: (targetDir?: string) => void;
  onFolderUploadClick: (targetDir?: string) => void;
}) {
  const { t } = useTranslation(UI_COMPONENTS_NS);

  return (
    <div data-slot="file-tree-section-actions" className="ml-auto flex items-center gap-px">
      <button
        type="button"
        data-slot="file-tree-section-new-folder"
        className={SECTION_ACTION_CLASS}
        onClick={() => props.onNewFolder(props.targetDir)}
        disabled={!props.canMutate}
        title={t("fileTree.contextMenu.newFolder")}
        aria-label={t("fileTree.contextMenu.newFolder")}
      >
        <FolderPlus className="size-4" aria-hidden />
      </button>
      <button
        type="button"
        data-slot="file-tree-section-upload"
        className={SECTION_ACTION_CLASS}
        onClick={() => props.onUploadClick(props.targetDir)}
        disabled={props.uploading || !props.canMutate}
        title={t("fileTree.upload")}
        aria-label={t("fileTree.upload")}
      >
        <Upload className="size-4" aria-hidden />
      </button>
      <button
        type="button"
        data-slot="file-tree-section-upload-folder"
        className={SECTION_ACTION_CLASS}
        onClick={() => props.onFolderUploadClick(props.targetDir)}
        disabled={props.uploading || !props.canMutate}
        title={t("fileTree.uploadFolder")}
        aria-label={t("fileTree.uploadFolder")}
      >
        <FolderInput className="size-4" aria-hidden />
      </button>
    </div>
  );
}

function UploadStatus({ percent, saving, onCancel }: { percent?: number; saving?: boolean; onCancel?: () => void }) {
  const { t } = useTranslation(UI_COMPONENTS_NS);

  return (
    <div className="mx-2 mb-2 space-y-1.5" aria-busy="true">
      <div className="flex items-center gap-1.5 text-xs text-text-muted">
        <span className="flex items-center gap-1.5" role="status" aria-live="polite">
          {saving && <Spinner size="xs" />}
          {saving ? t("fileTree.uploadSaving") : t("fileTree.uploadProgress", { percent: percent ?? 0 })}
        </span>
        {!saving && onCancel && (
          <button
            type="button"
            className="ml-auto rounded-sm px-1 hover:text-text-primary focus-visible:outline"
            onClick={onCancel}
          >
            {t("confirmDialog.cancel")}
          </button>
        )}
      </div>
      <Progress value={percent ?? 0} aria-label={t("fileTree.upload")} className="h-1" />
    </div>
  );
}

function FileTreeSections(props: FileTreeViewProps) {
  const { t } = useTranslation(UI_COMPONENTS_NS);
  const canMutate = props.canMutate ?? true;
  const uploadSection = props.uploadSection ?? "workspace";
  const sectionActions = {
    uploading: props.uploading,
    canMutate,
    onNewFolder: props.onNewFolder,
    onUploadClick: props.onUploadClick,
    onFolderUploadClick: props.onFolderUploadClick,
  };
  const interaction = {
    selectedPaths: props.selectedPaths,
    onSelectionChange: props.onSelectionChange,
    onSelect: props.onSelect,
    onDragStart: props.onDragStart,
    onDragEnd: props.onDragEnd,
    dropTarget: props.dropTarget,
    canMutate,
  };

  return (
    <div data-slot="file-tree-sections-layout" className="file-tree-sections-grid grid min-h-0 flex-1 overflow-hidden">
      <section
        data-upload-target=""
        className={cn("flex h-full min-h-0 flex-col", props.dropTarget === "" && "ring-1 ring-inset ring-brand")}
      >
        <div className={cn(SECTION_HEADING_CLASS, "pe-2.5 text-text-secondary")}>
          <span>{t("fileTree.workspace")}</span>
          <SectionActions targetDir="" {...sectionActions} />
        </div>
        {props.uploading && uploadSection === "workspace" && (
          <UploadStatus percent={props.uploadProgress} saving={props.uploadSaving} onCancel={props.onCancelUpload} />
        )}
        <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
          {props.showTree && props.workspaceHasNodes ? (
            <FileTreeArborist
              key={`workspace:${props.treeVersion}:${props.normalizedSearch}`}
              data={props.workspaceNodes}
              expandedIds={props.expandedIds}
              {...interaction}
              onToggle={props.onToggle}
              onRefresh={props.onRefresh}
              onNewFile={props.onNewFile}
            />
          ) : (
            <Feedback
              icon={<Folder className="size-6 opacity-65" />}
              text={t("fileTree.emptyState")}
              detail={t("fileTree.emptyHint")}
            />
          )}
        </div>
      </section>
      <section
        data-upload-target="user"
        className={cn(
          "flex h-full min-h-0 flex-col border-t border-border-subtle",
          props.dropTarget === "user" && "ring-1 ring-inset ring-brand",
        )}
      >
        <div className={cn(SECTION_HEADING_CLASS, "pe-2.5 text-text-primary")}>
          <span>{t("fileTree.user")}</span>
          <SectionActions targetDir="user" {...sectionActions} />
        </div>
        {props.uploading && uploadSection === "user" && (
          <UploadStatus percent={props.uploadProgress} saving={props.uploadSaving} onCancel={props.onCancelUpload} />
        )}
        <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
          {props.showTree && props.userHasNodes ? (
            <FileTreeArborist
              key={`user:${props.treeVersion}:${props.normalizedSearch}`}
              data={props.userNodes}
              expandedIds={props.expandedIds}
              {...interaction}
              onToggle={props.onToggle}
              onRefresh={props.onRefresh}
              onNewFile={props.onNewFile}
            />
          ) : (
            <Feedback
              icon={<Folder className="size-6 opacity-65" />}
              text={t("fileTree.userEmptyState")}
              // 「我的文件」分区高度只有工作区的一半：复用同一反馈组件但压缩间距，并隐去图标与第二行说明。
              className="file-tree-view-feedback--compact min-h-11 p-2"
            />
          )}
        </div>
      </section>
    </div>
  );
}

function Feedback({
  icon,
  text,
  detail,
  action,
  className,
}: {
  icon: ReactNode;
  text: string;
  detail?: string;
  action?: ReactNode;
  /** 分区级外观覆盖（由调用方传入），用于压缩「我的文件」分区的空态。 */
  className?: string;
}) {
  return (
    <div
      data-slot="file-tree-feedback"
      className={cn(
        "file-tree-view-feedback flex h-full flex-col items-center justify-center gap-2 p-5 text-center text-sm text-text-muted",
        className,
      )}
      role="status"
    >
      {icon}
      <p>{text}</p>
      {detail && <p>{detail}</p>}
      {action}
    </div>
  );
}
