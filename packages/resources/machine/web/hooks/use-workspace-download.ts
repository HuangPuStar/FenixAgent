import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { startWorkspaceDownload } from "../api/fs";
import { MACHINE_NS } from "../i18n/namespace";

/** 视图只保留下载准备状态，文件传输及大小分流归统一 API。 */
interface WorkspaceDownloadState {
  path: string;
  isDir: boolean;
  error: boolean;
}

/** 文件树、预览和编辑共用下载反馈；环境或视图目标换代时取消旧准备请求。 */
export function useWorkspaceDownload(envId: string | null, scope?: string | null) {
  const { t } = useTranslation(MACHINE_NS);
  const [download, setDownload] = useState<WorkspaceDownloadState | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 文件或环境切换需取消旧下载并清理状态。
  useEffect(() => {
    setDownload(null);
    return () => controllerRef.current?.abort();
  }, [envId, scope]);

  const startDownload = useCallback(
    async (path: string, isDir: boolean, size?: number) => {
      if (!envId) return;
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      setDownload({ path, isDir, error: false });
      try {
        toast.info(t("fileTree.preparingDownload"));
        const kind = await startWorkspaceDownload(envId, path, isDir, controller.signal, size);
        if (controller.signal.aborted || controllerRef.current !== controller) return;
        setDownload(null);
        if (kind === "native") toast.success(t("fileTree.downloadStarted"));
      } catch (error) {
        if (controller.signal.aborted || controllerRef.current !== controller) return;
        setDownload({ path, isDir, error: true });
        console.error("Download failed:", error);
        toast.error(error instanceof Error && error.message ? error.message : t("fileTree.downloadFailed"));
      } finally {
        if (controllerRef.current === controller) controllerRef.current = null;
      }
    },
    [envId, t],
  );
  return { download, startDownload };
}
