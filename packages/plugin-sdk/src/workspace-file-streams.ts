import { createHash } from "node:crypto";
import { constants, fstat, fsync, read as readBytes, writeFile } from "node:fs";
import { basename, resolve } from "node:path";
import type { ReadableStreamDefaultReader } from "node:stream/web";
import { promisify } from "node:util";
import { assertFileOperationPath, withWorkspaceFileParent } from "./secure-workspace-upload";
import { withWorkspaceStagingFile } from "./workspace-file-staging";
import { workspaceTransferError } from "./workspace-file-transfer-errors";
import { runWorkspaceUpload } from "./workspace-upload-receipts";

const statFd = promisify(fstat);
const syncFd = promisify(fsync);
const writeFd = promisify(writeFile);
const STREAM_CHUNK_BYTES = 64 * 1024;

type ByteStreamReader = Pick<ReadableStreamDefaultReader<Uint8Array>, "read" | "cancel" | "releaseLock">;

/** Minimal reader boundary shared by Bun, DOM and node:stream/web stream types. */
export interface WorkspaceByteSource {
  getReader(): ByteStreamReader;
}

/** Streaming imports publish only a complete, bounded object into a new path. */
export interface WorkspaceStreamWriteOptions {
  expectedSize: number;
  maxBytes: number;
  signal?: AbortSignal;
  opId?: string;
  /** Notify the execution owner once, after a first successful publish is recorded. */
  onCommitted?: () => void;
}

/** Bind cancellation to a blocked stream read without buffering later chunks. */
async function readChunk(reader: ByteStreamReader, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!signal) return reader.read();
  let rejectAbort: (reason: unknown) => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const abort = () => rejectAbort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    return await Promise.race([reader.read(), aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Stage a stream under an opened parent, then publish using atomic no-replace linking. */
export async function writeWorkspaceFileStream(
  workspace: string,
  path: string,
  source: WorkspaceByteSource,
  options: WorkspaceStreamWriteOptions,
): Promise<{ size: number; version: string }> {
  options.signal?.throwIfAborted();
  assertFileOperationPath(workspace, path);
  return withWorkspaceFileParent(workspace, path, true, (io) =>
    withWorkspaceStagingFile(workspace, io, async (staged) => {
      const fd = staged.fd;
      const reader = source.getReader();
      const hash = createHash("sha256");
      let size = 0;
      try {
        for (;;) {
          const next = await readChunk(reader, options.signal);
          options.signal?.throwIfAborted();
          if (next.done) break;
          size += next.value.byteLength;
          if (size > options.maxBytes) throw workspaceTransferError("EFBIG", "File exceeds the transfer size limit");
          if (size > options.expectedSize)
            throw workspaceTransferError(
              "TRANSFER_SIZE_MISMATCH",
              "Transferred file length differs from its declaration",
            );
          hash.update(next.value);
          await writeFd(fd, next.value);
        }
        if (size !== options.expectedSize)
          throw workspaceTransferError(
            "TRANSFER_SIZE_MISMATCH",
            "Transferred file length differs from its declaration",
          );
        await syncFd(fd);
        const version = hash.digest("hex");
        let committed = false;
        const result = await runWorkspaceUpload(resolve(workspace, path), { opId: options.opId }, version, async () => {
          options.signal?.throwIfAborted();
          staged.publish();
          committed = true;
          return { version };
        });
        if (committed) options.onCommitted?.();
        return { size, version: result.version };
      } finally {
        try {
          await reader.cancel();
        } finally {
          reader.releaseLock();
        }
      }
    }),
  );
}

/** Source data is valid only while its secure descriptor remains open. */
export interface WorkspaceReadStream {
  stream: ReadableStream<Uint8Array<ArrayBuffer>>;
  size: number;
  name: string;
}

/** Consume a confined regular file with bounded reads and a final consistency check. */
export async function withWorkspaceFileReadStream<T>(
  workspace: string,
  path: string,
  options: { maxBytes: number; signal?: AbortSignal },
  consume: (source: WorkspaceReadStream) => Promise<T>,
): Promise<T> {
  options.signal?.throwIfAborted();
  assertFileOperationPath(workspace, path);
  return withWorkspaceFileParent(workspace, path, false, async (io) => {
    const fd = io.open(io.name, constants.O_RDONLY | constants.O_NONBLOCK);
    let closed = false;
    let pending: Promise<number> | undefined;
    try {
      const before = await statFd(fd);
      if (!before.isFile()) throw workspaceTransferError("EINVAL", "Only regular files can be transferred");
      if (before.size > options.maxBytes) throw workspaceTransferError("EFBIG", "File exceeds the transfer size limit");
      let size = 0;
      const stream = new ReadableStream<Uint8Array<ArrayBuffer>>(
        {
          async pull(controller) {
            if (closed) return;
            options.signal?.throwIfAborted();
            const chunk = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, options.maxBytes - size + 1));
            pending = new Promise<number>((resolve, reject) =>
              readBytes(fd, chunk, 0, chunk.length, null, (error, count) => (error ? reject(error) : resolve(count))),
            );
            const count = await pending;
            if (closed) return;
            options.signal?.throwIfAborted();
            if (!count) {
              closed = true;
              controller.close();
              return;
            }
            size += count;
            if (size > options.maxBytes) throw workspaceTransferError("EFBIG", "File exceeds the transfer size limit");
            if (size > before.size)
              throw workspaceTransferError("TRANSFER_SOURCE_CHANGED", "Source file changed during transfer");
            controller.enqueue(chunk.subarray(0, count));
          },
          cancel() {
            closed = true;
          },
        },
        { highWaterMark: 0 },
      );
      const result = await consume({ stream, size: before.size, name: basename(path) });
      options.signal?.throwIfAborted();
      const after = await statFd(fd);
      if (
        size !== before.size ||
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs
      )
        throw workspaceTransferError("TRANSFER_SOURCE_CHANGED", "Source file changed during transfer");
      return result;
    } finally {
      closed = true;
      try {
        await pending;
      } finally {
        io.close(fd);
      }
    }
  });
}
