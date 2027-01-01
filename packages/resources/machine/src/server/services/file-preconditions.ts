import { computeReadFingerprint, matchesFileVersion } from "@fenix/plugin-sdk/file-delete-contract";
import { FileServiceError } from "./file-types";

/** If-Match 版本比对（§4.4）：当前版本（size+mtimeMs 派生 ETag，与读侧 read 指纹
 *  computeReadFingerprint 同源同规则）与消费者读取时携带的 ETag 不一致 → 409
 *  version_conflict + 当前版本回显（覆盖可感知性：消费者据此提示"文件已被修改"）。
 *  只保护"消费者-消费者"读改写——Agent 工具写入不走 HTTP、无 ETag，不参与比对
 *  （文档边界 §4.4）；mtime 缺失（远程弱指纹）时退化为 size-only 比对。 */
export function assertVersionMatch(
  ifMatch: string | undefined,
  displayPath: string,
  size: number,
  mtimeMs: number | undefined,
): void {
  if (ifMatch === undefined) return;
  const currentEtag = computeReadFingerprint(size, mtimeMs);
  if (!matchesFileVersion(ifMatch, currentEtag)) {
    throw new FileServiceError(`文件已被修改 (${displayPath})，请刷新后重试`, "version_conflict", 409, {
      etag: currentEtag,
      mtimeMs: mtimeMs ?? 0,
      size,
    });
  }
}
