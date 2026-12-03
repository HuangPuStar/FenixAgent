import { formatFileSize } from "@fenix/ui-components/lib/format";
import { ApiError } from "@fenix/web-runtime/api/request";
import type { TFunction } from "i18next";
import type { MACHINE_NS } from "../i18n/namespace";

/**
 * 取一句可上屏的失败原因。
 *
 * `path_conflict` 与大文件显式覆盖换成本包稳定文案：前者的 message 可能带上内部路径与 syscall 措辞，
 * 且此时用户下一步动作固定是「改名重试」，不需要原文。其余错误一律回显服务端 message
 * （`unwrap` 抛出的 `ApiError.message` 即错误信封原文），让用户与测试都能定位后端故障；
 * 仅当 message 为空（服务端未给出可读描述，或抛出的是非 Error 值）时才退回 `fallback` 字典文案。
 */
export function getFileOperationErrorMessage(error: unknown, t: TFunction<typeof MACHINE_NS>, fallback: string) {
  if (error instanceof ApiError && error.code === "path_conflict") return t("fileTree.pathConflict");
  if (error instanceof ApiError && error.code === "large_file_overwrite") return t("fileTree.largeFileOverwrite");
  if (error instanceof ApiError && error.code === "payload_too_large") {
    const details = error.data;
    if (
      typeof details === "object" &&
      details !== null &&
      "maxBytes" in details &&
      typeof details.maxBytes === "number" &&
      details.maxBytes > 0 &&
      "failedFile" in details &&
      typeof details.failedFile === "string"
    )
      return t("filePicker.fileTooLarge", { name: details.failedFile, max: formatFileSize(details.maxBytes) });
  }
  return error instanceof Error && error.message ? error.message : fallback;
}

/** 上传回执完整时呈现确认的部分结果；缺失回执不推断文件是否已落盘。 */
export function getFileUploadErrorMessage(error: unknown, t: TFunction<typeof MACHINE_NS>): string {
  const message = getFileOperationErrorMessage(error, t, t("fileTree.uploadFailed"));
  const details = error instanceof ApiError ? error.data : undefined;
  if (
    typeof details === "object" &&
    details !== null &&
    "completedFiles" in details &&
    Array.isArray(details.completedFiles) &&
    details.completedFiles.every(
      (file: unknown) => typeof file === "object" && file !== null && "path" in file && typeof file.path === "string",
    ) &&
    "remainingFiles" in details &&
    Array.isArray(details.remainingFiles) &&
    details.remainingFiles.every((path: unknown) => typeof path === "string")
  ) {
    const counts = {
      message,
      completedCount: details.completedFiles.length,
      remainingCount: details.remainingFiles.length,
    };
    if (
      "uncertainFiles" in details &&
      Array.isArray(details.uncertainFiles) &&
      details.uncertainFiles.length > 0 &&
      details.uncertainFiles.every((path: unknown) => typeof path === "string" && path.length > 0)
    ) {
      return t("fileTree.uploadPartialUnknown", { ...counts, uncertainFile: details.uncertainFiles.join(", ") });
    }
    if ("failedFile" in details && typeof details.failedFile === "string" && details.failedFile.length > 0) {
      return t("fileTree.uploadPartialFailed", { ...counts, failedFile: details.failedFile });
    }
  }
  return t("fileTree.uploadPartialIndeterminate", { message });
}
