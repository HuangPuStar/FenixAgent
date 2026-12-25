import { execFile } from "node:child_process";
import type { EventEmitter } from "node:events";
import { writeFile } from "node:fs/promises";

/** 四种引擎的归档暂存共用同一份准备任务取消信号。 */
export interface SkillArchiveDependencies {
  signal?: AbortSignal;
  fetch?: typeof fetch;
  extractArchive?: (archivePath: string, targetDir: string, signal?: AbortSignal) => Promise<void>;
}

async function extractArchive(archivePath: string, targetDir: string, signal?: AbortSignal): Promise<void> {
  // 取消 execFile 时回调可能先于进程退出，必须等 close 后才能清理暂存目录。
  await new Promise<void>((resolve, reject) => {
    let failure: Error | null = null;
    const child = execFile(
      "unzip",
      ["-oq", archivePath, "-d", targetDir],
      { signal, killSignal: "SIGKILL" },
      (error) => {
        failure = error;
      },
    );
    // Bun 的 ChildProcess 声明缺少 Node 运行时提供的事件接口。
    const events = child as unknown as Pick<EventEmitter, "once">;
    events.once("close", () => {
      if (signal?.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else resolve();
    });
  });
}

/** 从请求到解压都受同一次准备的截止时间约束。调用方只在整个批次完成后替换目录。 */
export async function stageSkillArchive(
  name: string,
  url: string,
  archivePath: string,
  targetDir: string,
  dependencies: SkillArchiveDependencies,
): Promise<void> {
  const { signal, fetch: download = fetch, extractArchive: extract = extractArchive } = dependencies;
  signal?.throwIfAborted();
  const response = await download(url, { signal });
  if (!response.ok) {
    throw new Error(`Failed to download skill '${name}': ${response.status} ${response.statusText}`);
  }
  const archive = Buffer.from(await response.arrayBuffer());
  signal?.throwIfAborted();
  await writeFile(archivePath, archive, { signal });
  signal?.throwIfAborted();
  await extract(archivePath, targetDir, signal);
  signal?.throwIfAborted();
}
