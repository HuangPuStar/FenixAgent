import { type ChangeEvent, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { uploadFiles as uploadWorkspaceFiles } from "../api/fs";
import { MACHINE_NS } from "../i18n/namespace";
import { collectDroppedUpload } from "../lib/dropped-files";
import { getFileUploadErrorMessage } from "../lib/file-operation-errors";
import { type FileMutationLock, type FileMutationTask, useFileMutationLock } from "./use-file-mutation-lock";

/**
 * workspace 文件上传的唯一前端入口（容量校验、按字节分批、进度、幂等 opId）。
 *
 * 归属：随文件域客户端一起落 `@fenix/resource-machine`（台账 `ce-standards-todo.md` D2，2026-09-24
 * 由宿主 `apps/web/src/shell/artifacts/use-file-uploads.ts` 迁入，该簇 2026-09-28 归位到
 * `apps/web/src/pages/agent-panel/artifacts/`、本文件不在其中）。文案改由本包命名空间自持
 * （键的最终所在地 = 包的 owner），调用方不再注入 `t`——旧签名要求调用方传同 NS 的 `t`，
 * 迁包后那是跨包隐式契约。
 */
interface UseFileUploadsOptions {
  envId: string | null;
  targetDir?: string;
  getTargetDir?: () => string | undefined;
  onUploaded: () => void;
  onError: (message: string) => void;
  enabled?: boolean;
  mutationLock?: FileMutationLock;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/**
 * 文件/文件夹上传的唯一前端入口。目标目录仍是 workspace 相对路径，服务端负责词法校验、
 * realpath 越界防护与权限判断；这里仅提供容量校验、进度和幂等 opId。
 */
export function useFileUploads({
  envId,
  targetDir,
  getTargetDir,
  onUploaded,
  onError,
  enabled = true,
  mutationLock: sharedLock,
}: UseFileUploadsOptions) {
  const { t } = useTranslation(MACHINE_NS);
  const localLock = useFileMutationLock(envId);
  const mutationLock = sharedLock ?? localLock;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadCancellable, setUploadCancellable] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{
    percent: number;
    saving: boolean;
    /** 本次上传的落点，文件树据此把进度显示在对应分区。 */
    targetDir: string;
  } | null>(null);
  const uploadControllerRef = useRef<AbortController | null>(null);
  const cancellableControllerRef = useRef<AbortController | null>(null);
  const envIdRef = useRef(envId);

  useEffect(() => {
    if (envIdRef.current !== envId) uploadControllerRef.current?.abort();
    envIdRef.current = envId;
  }, [envId]);
  useEffect(
    () => () => {
      envIdRef.current = null;
      uploadControllerRef.current?.abort();
    },
    [],
  );

  const uploadWithinTask = useCallback(
    async (
      task: FileMutationTask,
      files: File[],
      onProgress?: (percent: number) => void,
      relativePaths?: string[],
      targetDirOverride?: string,
    ) => {
      if (!envId || files.length === 0 || !mutationLock.isCurrent(task)) return;
      const uploadTargetDir =
        targetDirOverride !== undefined ? targetDirOverride : (getTargetDir?.() ?? targetDir ?? "");
      const controller = task.controller;
      uploadControllerRef.current = controller;
      cancellableControllerRef.current = null;
      setUploadCancellable(false);
      setUploading(true);
      setUploadProgress({ percent: 0, saving: false, targetDir: uploadTargetDir });
      try {
        await uploadWorkspaceFiles(envId, files, {
          targetDir: uploadTargetDir,
          relativePaths,
          signal: controller.signal,
          onCancellableChange: (cancellable) => {
            if (uploadControllerRef.current !== controller || controller.signal.aborted) return;
            cancellableControllerRef.current = cancellable ? controller : null;
            setUploadCancellable(cancellable);
          },
          onProgress: (percent) => {
            if (uploadControllerRef.current !== controller || controller.signal.aborted) return;
            setUploadProgress((previous) => ({
              percent,
              saving: previous?.saving ?? false,
              targetDir: uploadTargetDir,
            }));
            onProgress?.(percent);
          },
          onSaving: (saving) => {
            if (uploadControllerRef.current !== controller || controller.signal.aborted) return;
            setUploadProgress((previous) => ({ percent: previous?.percent ?? 0, saving, targetDir: uploadTargetDir }));
          },
        });
        if (mutationLock.isCurrent(task)) onUploaded();
      } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) return;
        console.error("Workspace upload failed:", error);
        onError(getFileUploadErrorMessage(error, t));
        if (envIdRef.current === envId) onUploaded();
      } finally {
        if (uploadControllerRef.current === controller) {
          uploadControllerRef.current = null;
          cancellableControllerRef.current = null;
          setUploadCancellable(false);
          setUploading(false);
          setUploadProgress(null);
        }
      }
    },
    [envId, getTargetDir, mutationLock, onError, onUploaded, t, targetDir],
  );

  const uploadFiles = useCallback(
    async (
      files: File[],
      onProgress?: (percent: number) => void,
      relativePaths?: string[],
      targetDirOverride?: string,
    ) => {
      if (!enabled) return;
      const task = mutationLock.acquire();
      if (!task) return;
      try {
        await uploadWithinTask(task, files, onProgress, relativePaths, targetDirOverride);
      } finally {
        mutationLock.release(task);
      }
    },
    [enabled, mutationLock, uploadWithinTask],
  );

  // 同步门禁先于 React 重绘关闭，避免旧按钮中断已经开始的执行端保存。
  const cancelUpload = useCallback(() => cancellableControllerRef.current?.abort(), []);

  const handleFileInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files ?? []);
      event.target.value = "";
      void uploadFiles(files, undefined, undefined, undefined);
    },
    [uploadFiles],
  );

  const uploadDroppedFiles = useCallback(
    async (dataTransfer: DataTransfer, targetDirOverride?: string) => {
      if (!enabled) return;
      const task = mutationLock.acquire();
      if (!task) return;
      try {
        const dropped = await collectDroppedUpload(dataTransfer, () =>
          targetDirOverride !== undefined ? targetDirOverride : (getTargetDir?.() ?? targetDir ?? ""),
        );
        if (!mutationLock.isCurrent(task)) return;
        await uploadWithinTask(task, dropped.files, undefined, dropped.relativePaths, dropped.targetDir);
      } catch (error) {
        console.error("Reading dropped workspace files failed:", error);
        if (mutationLock.isCurrent(task)) onError(t("fileTree.uploadFailed"));
      } finally {
        mutationLock.release(task);
      }
    },
    [enabled, getTargetDir, mutationLock, onError, t, targetDir, uploadWithinTask],
  );

  const handleFolderInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files ?? []);
      const relativePaths = files.map((file) => file.webkitRelativePath || file.name);
      event.target.value = "";
      void uploadFiles(files, undefined, relativePaths);
    },
    [uploadFiles],
  );

  return {
    fileInputRef,
    folderInputRef,
    uploading,
    uploadCancellable,
    cancelUpload,
    uploadProgress,
    uploadFiles,
    uploadDroppedFiles,
    handleFileInputChange,
    handleFolderInputChange,
  };
}
