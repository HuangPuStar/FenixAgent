import {
  collectDirectoryPaths,
  filterFileTree,
  findFileNode,
  getRootFileTreePaths,
  getVisibleFileTreePaths,
  type ParsedFileNode,
  parsePathsToTree,
  splitFileTreeSections,
} from "@fenix/ui-components/components/file-tree-model";
import { FileTreeView } from "@fenix/ui-components/components/file-tree-view";
import { unwrap } from "@fenix/web-runtime/api/request";
import { useRequest } from "ahooks";
import { type ReactNode, useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import { fsApi } from "../api/fs";
import { useFileMutationLock } from "../hooks/use-file-mutation-lock";
import { useFileTreeEvents } from "../hooks/use-file-tree-events";
import { useFileTreeInputDialog } from "../hooks/use-file-tree-input-dialog";
import { useFileTreeInteractions } from "../hooks/use-file-tree-interactions";
import { useFileTreeOperations } from "../hooks/use-file-tree-operations";
import { useFileUploads } from "../hooks/use-file-uploads";
import { useWorkspaceDownload } from "../hooks/use-workspace-download";
import type { WorkspaceFilesChange } from "../lib/workspace-file-operations";
import { FileTreeMoveDialog } from "./file-tree-move-dialog";

/** 上传落点在 user 作用域时归「我的文件」，其余归工作区。 */
export function resolveUploadSection(targetDir: string): "workspace" | "user" {
  const normalized = targetDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return normalized === "user" || normalized.startsWith("user/") ? "user" : "workspace";
}

interface FileTreeTabProps {
  envId: string | null;
  onPreviewFile: (path: string) => void;
  onReferenceFile: (path: string, name: string) => void;
  onFilesChanged: (change: WorkspaceFilesChange) => void;
  headerActions?: ReactNode;
  onExternalFileChange?: (change: { kind: "paths" | "invalidate-all"; paths: readonly string[] }) => void;
  onManualRefresh?: () => void;
  /** Reuse sizes already received by tree loading and file events. */
  onFileSizes?: (sizes: Readonly<Record<string, number>>) => void;
  refreshVersion?: number;
  beforeMutation?: (paths: readonly string[], kind: "move" | "delete") => Promise<boolean>;
}

/** 文件树装配：读取与事件、上传、交互和写操作分别由各自 hook 管理。 */
export function FileTreeTab({
  envId,
  onPreviewFile,
  onReferenceFile,
  onFilesChanged,
  headerActions,
  onExternalFileChange,
  onManualRefresh,
  onFileSizes,
  refreshVersion = 0,
  beforeMutation,
}: FileTreeTabProps) {
  const treeDataRef = useRef<ParsedFileNode[]>([]);
  const [treeVersion, setTreeVersion] = useState(0);
  const [searchQuery, setSearchQuery] = useState("");
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const [expandedPaths, setExpandedPaths] = useState<string[]>([]);
  const [searchExpandedPaths, setSearchExpandedPaths] = useState<string[]>([]);
  const [stale, setStale] = useState(false);
  const [moveRequest, setMoveRequest] = useState<{ envId: string; paths: string[]; directory: string } | null>(null);
  if (moveRequest && moveRequest.envId !== envId) setMoveRequest(null);
  const { download, startDownload } = useWorkspaceDownload(envId);
  const cancelEventsRef = useRef<(() => void) | null>(null);

  const applyTree = useCallback(
    (paths: string[], mtimes?: Record<string, number>, sizes?: Record<string, number>) => {
      const sorted = [...paths].sort((a, b) => (mtimes?.[b] ?? 0) - (mtimes?.[a] ?? 0));
      treeDataRef.current = parsePathsToTree(sorted, mtimes, sizes);
      const search = searchQueryRef.current.trim().toLocaleLowerCase();
      if (search) setSearchExpandedPaths(collectDirectoryPaths(filterFileTree(treeDataRef.current, search)));
      setStale(false);
      setTreeVersion((version) => version + 1);
      onFileSizes?.(sizes ?? {});
    },
    [onFileSizes],
  );

  const {
    loading,
    refresh: refreshTree,
    cancel: cancelRequestedTree,
  } = useRequest(() => unwrap(fsApi.tree(envId!)), {
    ready: !!envId,
    onBefore: () => cancelEventsRef.current?.(),
    refreshDeps: [envId, refreshVersion],
    onSuccess: (data) => applyTree(data?.paths ?? [], data?.mtimes, data?.sizes),
    onError: (error) => {
      console.error("Failed to load file tree:", error);
      setStale(true);
    },
  });
  const handleEventsUnavailable = useCallback((error: unknown) => {
    console.error("Failed to revalidate file tree:", error);
    setStale(true);
  }, []);
  const applyEventTree = useCallback(
    (paths: string[], mtimes?: Record<string, number>, sizes?: Record<string, number>) => {
      cancelRequestedTree();
      applyTree(paths, mtimes, sizes);
    },
    [cancelRequestedTree, applyTree],
  );
  const events = useFileTreeEvents({
    envId,
    applyTree: applyEventTree,
    onUnavailable: handleEventsUnavailable,
    onFileChanged: onExternalFileChange,
  });
  cancelEventsRef.current = events.cancelRevalidation;

  const uploadTargetRef = useRef<string | undefined>(undefined);
  const mutationLock = useFileMutationLock(envId);
  const handleUploadError = useCallback((message: string) => toast.error(message), []);
  const uploads = useFileUploads({
    envId,
    enabled: !stale,
    mutationLock,
    targetDir: undefined,
    getTargetDir: () => uploadTargetRef.current,
    onUploaded: refreshTree,
    onError: handleUploadError,
  });
  const normalizedSearch = searchQuery.trim().toLocaleLowerCase();
  const visibleTree = filterFileTree(treeDataRef.current, normalizedSearch);
  const sections = splitFileTreeSections(visibleTree);
  const expandedIds = normalizedSearch ? searchExpandedPaths : expandedPaths;
  const visiblePaths = [
    ...getVisibleFileTreePaths(sections.workspace, expandedIds),
    ...getVisibleFileTreePaths(sections.user, expandedIds),
  ];

  const operations = useFileTreeOperations({
    envId,
    mutationLock,
    enabled: !stale,
    getTree: () => treeDataRef.current,
    onChanged: onFilesChanged,
    onSelectionChange: (paths) => interactions.setSelectedPaths(paths),
    refreshTree: (markStale) => {
      if (markStale) setStale(true);
      refreshTree();
    },
    beforeMutation,
  });
  const interactions = useFileTreeInteractions({
    envId,
    searchQuery,
    treeVersion,
    getTree: () => treeDataRef.current,
    visiblePaths,
    enabled: !!envId && !stale && !operations.busy,
    onPreviewFile,
    moveToDirectory: operations.moveToDirectory,
    uploadDroppedFiles: uploads.uploadDroppedFiles,
  });
  const input = useFileTreeInputDialog(operations, interactions.closeContextMenu);

  function handleSearchChange(query: string) {
    setSearchQuery(query);
    setSearchExpandedPaths(
      collectDirectoryPaths(filterFileTree(treeDataRef.current, query.trim().toLocaleLowerCase())),
    );
  }
  function handleToggle(path: string, expanded: boolean) {
    const update = (paths: string[]) =>
      expanded ? (paths.includes(path) ? paths : [...paths, path]) : paths.filter((item) => item !== path);
    if (normalizedSearch) setSearchExpandedPaths(update);
    else setExpandedPaths(update);
  }
  function handleReference() {
    const menu = interactions.contextMenu;
    if (!menu) return;
    for (const path of menu.paths ?? [menu.path]) {
      onReferenceFile(path, path.split("/").pop() ?? path);
    }
    interactions.closeContextMenu();
  }

  function handleMoveRequest(path: string, paths: string[]) {
    if (!envId || stale || operations.busy) return;
    const slash = path.lastIndexOf("/");
    setMoveRequest({ envId, paths: getRootFileTreePaths(paths), directory: slash < 0 ? "" : path.slice(0, slash) });
    interactions.closeContextMenu();
  }

  const handleDownload = useCallback(
    (nodePath: string, isDir: boolean) =>
      startDownload(nodePath, isDir, findFileNode(treeDataRef.current, nodePath)?.size),
    [startDownload],
  );

  const isEmpty = !loading && treeDataRef.current.length === 0;
  return (
    <>
      <FileTreeView
        canMutate={!!envId && !stale && !operations.busy}
        headerActions={headerActions}
        loading={loading && treeDataRef.current.length === 0}
        stale={stale}
        uploading={uploads.uploading}
        uploadProgress={uploads.uploadProgress?.percent}
        uploadSaving={uploads.uploadProgress?.saving}
        onCancelUpload={uploads.uploadCancellable ? uploads.cancelUpload : undefined}
        uploadSection={uploads.uploadProgress ? resolveUploadSection(uploads.uploadProgress.targetDir) : undefined}
        dragOver={interactions.dragOver}
        dropTarget={interactions.dropTarget}
        selectedPaths={interactions.selectedPaths}
        searchQuery={searchQuery}
        normalizedSearch={normalizedSearch}
        treeVersion={treeVersion}
        showTree={!!envId && !(isEmpty && !stale)}
        hasSearchResults={sections.workspace.length > 0 || sections.user.length > 0}
        workspaceHasNodes={sections.workspace.length > 0}
        userHasNodes={sections.user.length > 0}
        expandedIds={expandedIds}
        workspaceNodes={sections.workspace}
        userNodes={sections.user}
        contextMenu={interactions.contextMenu}
        deleteConfirm={operations.deleteConfirm}
        deleting={operations.deleting}
        download={download}
        fileInputRef={uploads.fileInputRef}
        folderInputRef={uploads.folderInputRef}
        onSelect={interactions.handleSelect}
        onSelectionChange={interactions.setSelectedPaths}
        onClearSelection={interactions.clearSelection}
        onToggle={handleToggle}
        onSearchChange={handleSearchChange}
        onRefresh={() => {
          refreshTree();
          onManualRefresh?.();
        }}
        onUploadClick={(target) => {
          uploadTargetRef.current = target;
          uploads.fileInputRef.current?.click();
        }}
        onFolderUploadClick={(target) => {
          uploadTargetRef.current = target;
          uploads.folderInputRef.current?.click();
        }}
        onFileInputChange={uploads.handleFileInputChange}
        onFolderInputChange={uploads.handleFolderInputChange}
        onDragStart={interactions.handleDragStart}
        onDragEnd={interactions.handleDragEnd}
        onDragOver={interactions.handleDragOver}
        onDragEnter={interactions.handleDragEnter}
        onDragLeave={interactions.handleDragLeave}
        onDrop={interactions.handleDrop}
        onContextMenu={interactions.handleContextMenu}
        onReference={handleReference}
        onDownload={handleDownload}
        onRenameRequest={(path, name) => input.open("rename", path, name)}
        onMoveRequest={handleMoveRequest}
        onDeleteRequest={(path) => {
          operations.requestDelete(interactions.contextMenu?.paths ?? [path]);
          interactions.closeContextMenu();
        }}
        onNewFile={(path) => input.open("newFile", path)}
        onNewFolder={input.openFolder}
        onCloseDelete={operations.closeDelete}
        onConfirmDelete={() => {
          void operations.confirmDelete();
        }}
      />
      {input.dialog}
      {moveRequest && moveRequest.envId === envId && (
        <FileTreeMoveDialog
          initialPaths={moveRequest.paths}
          initialDirectory={moveRequest.directory}
          tree={treeDataRef.current}
          submitting={operations.busy}
          refreshing={loading}
          stale={stale}
          onClose={() => setMoveRequest(null)}
          onRetry={refreshTree}
          onMove={operations.moveToDirectory}
          onCreateFolder={input.openFolder}
        />
      )}
    </>
  );
}
