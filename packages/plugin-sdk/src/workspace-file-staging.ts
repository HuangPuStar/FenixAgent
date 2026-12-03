import { randomUUID } from "node:crypto";
import { constants, fstatSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { type WorkspaceFileParent, withWorkspaceFileParent } from "./secure-workspace-upload";

/** Service-owned staging lives outside every environment's workspace API boundary. */
export const WORKSPACE_STAGING_DIRECTORY = ".fenix-transfer-staging";

/** Reject an unsafe pre-existing staging directory instead of trusting its pathname. */
export function assertPrivateStagingDirectory(fd: number): void {
  const info = fstatSync(fd);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
    throw Object.assign(new Error("Unsafe file transfer staging directory"), { code: "EPERM" });
}

/** A staged inode whose publication cannot resolve a user-controlled workspace name. */
export interface WorkspaceStagingFile {
  fd: number;
  publish(): void;
}

/** Use an unnamed inode on Linux, otherwise an isolated same-volume service directory. */
export async function withWorkspaceStagingFile<T>(
  workspace: string,
  target: WorkspaceFileParent,
  consume: (staged: WorkspaceStagingFile) => Promise<T>,
): Promise<T> {
  if (process.platform === "linux") {
    let fd: number | undefined;
    try {
      // O_TMPFILE includes O_DIRECTORY; unnamed files are reclaimed by the kernel after a crash.
      fd = target.open(".", constants.O_WRONLY | constants.O_DIRECTORY | 0x400000);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && ["EINVAL", "EISDIR", "ENOTSUP"].includes(String(error.code))))
        throw error;
    }
    if (fd !== undefined) {
      const temporaryFd = fd;
      try {
        return await consume({ fd, publish: () => target.linkDescriptor(temporaryFd) });
      } finally {
        target.close(fd);
      }
    }
  }
  const parent = dirname(await realpath(workspace));
  const name = `${WORKSPACE_STAGING_DIRECTORY}/${randomUUID()}.part`;
  return withWorkspaceFileParent(parent, name, true, async (staging) => {
    assertPrivateStagingDirectory(staging.directory);
    if (fstatSync(staging.directory).dev !== fstatSync(target.directory).dev)
      throw Object.assign(new Error("Filesystem does not support safe atomic staging"), { code: "EXDEV" });
    const fd = staging.open(staging.name, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
    try {
      return await consume({ fd, publish: () => target.linkFrom(staging.directory, staging.name) });
    } finally {
      staging.close(fd);
      staging.unlink(staging.name);
    }
  });
}
