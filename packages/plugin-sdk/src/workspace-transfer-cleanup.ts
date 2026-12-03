import { constants, fstat } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { withWorkspaceFileParent } from "./secure-workspace-upload";
import { assertPrivateStagingDirectory, WORKSPACE_STAGING_DIRECTORY } from "./workspace-file-staging";

const statFd = promisify(fstat);
const STAGING_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.part$/;
const ABANDONED_AFTER_MS = 24 * 60 * 60_000;

/** Clean service-owned staging only; names inside a user workspace never establish ownership. */
export async function cleanupWorkspaceTransferFiles(workspace: string, signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted();
  const parent = dirname(await realpath(workspace));
  const cutoff = Date.now() - ABANDONED_AFTER_MS;
  let removed = 0;
  try {
    await withWorkspaceFileParent(parent, `${WORKSPACE_STAGING_DIRECTORY}/.scan`, false, async (staging) => {
      signal?.throwIfAborted();
      assertPrivateStagingDirectory(staging.directory);
      for (const entry of await readdir(join(parent, WORKSPACE_STAGING_DIRECTORY), { withFileTypes: true })) {
        signal?.throwIfAborted();
        if (!entry.isFile() || !STAGING_NAME.test(entry.name)) continue;
        const fd = staging.open(entry.name, constants.O_RDONLY | constants.O_NONBLOCK);
        try {
          const info = await statFd(fd);
          signal?.throwIfAborted();
          if (info.isFile() && info.mtimeMs < cutoff) {
            staging.unlink(entry.name);
            removed++;
          }
        } finally {
          staging.close(fd);
        }
      }
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  signal?.throwIfAborted();
  return removed;
}
