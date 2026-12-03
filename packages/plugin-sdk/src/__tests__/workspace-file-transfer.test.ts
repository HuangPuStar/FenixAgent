import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { withWorkspaceFileReadStream, writeWorkspaceFileStream } from "../workspace-file-streams";
import { exportWorkspaceFile, importWorkspaceFile } from "../workspace-file-transfer";
import { cleanupWorkspaceTransferFiles } from "../workspace-transfer-cleanup";

let root: string;
let server: ReturnType<typeof Bun.serve>;
let received: Uint8Array;
let sourceGate: Promise<void> | undefined;
const content = new TextEncoder().encode("workspace transfer content");

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "fenix-transfer-test-"));
  root = join(directory, "workspace");
  await mkdir(root);
  received = new Uint8Array();
  sourceGate = undefined;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/denied") return new Response("private upstream error", { status: 403 });
      if (url.pathname === "/redirect") return Response.redirect(`${url.origin}/source`, 302);
      if (request.method === "PUT") {
        received = new Uint8Array(await request.arrayBuffer());
        return new Response(null, { status: 200 });
      }
      if (request.headers.get("if-match") !== '"source-v1"') return new Response(null, { status: 412 });
      await sourceGate;
      return new Response(content, { headers: { ETag: '"source-v1"' } });
    },
  });
});

afterEach(async () => {
  await server.stop(true);
  await rm(dirname(root), { recursive: true, force: true });
});

function source(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function importParams(path = "user/data.bin") {
  return {
    path,
    downloadUrl: new URL("/source", server.url).href,
    expectedSize: content.byteLength,
    expectedEtag: '"source-v1"',
  };
}

// 真实 HTTP 下载必须完整落盘并产生与提交字节一致的内容版本。
test("imports a remote object into its confined workspace", async () => {
  const result = await importWorkspaceFile(root, importParams());
  expect(result).toEqual({
    name: "data.bin",
    path: "user/data.bin",
    size: content.byteLength,
    version: createHash("sha256").update(content).digest("hex"),
  });
  expect(new Uint8Array(await readFile(join(root, "user/data.bin")))).toEqual(content);
  expect(await readdir(join(root, "user"))).toEqual(["data.bin"]);
});

// 已完成请求的回执可重复返回，但不同请求不能覆盖同名文件。
test("replays import receipts and rejects an unrelated existing target", async () => {
  const params = importParams();
  const first = await importWorkspaceFile(root, params, { opId: "transfer-retry-1" });
  expect(await importWorkspaceFile(root, params, { opId: "transfer-retry-1" })).toEqual(first);
  await expect(importWorkspaceFile(root, params)).rejects.toMatchObject({ code: "EEXIST" });
  expect(await readFile(join(root, params.path), "utf8")).toBe("workspace transfer content");
});

// 仅首次原子发布触发变更通知，回执重放不能制造第二个上传事件。
test("notifies observers only when a new file is committed", async () => {
  let committed = 0;
  const options = {
    opId: "transfer-notification-1",
    onCommitted: () => {
      committed++;
    },
  };
  await importWorkspaceFile(root, importParams(), options);
  await importWorkspaceFile(root, importParams(), options);
  expect(committed).toBe(1);
});

// 对象长度变化必须在原子发布前失败，不能留下目标或暂存文件。
test("rejects an object whose byte length differs from the declaration", async () => {
  await expect(
    importWorkspaceFile(root, { ...importParams(), expectedSize: content.byteLength + 1 }),
  ).rejects.toMatchObject({ code: "TRANSFER_SIZE_MISMATCH" });
  const files = await readdir(root, { recursive: true });
  expect(files.filter((name) => name.endsWith(".bin") || name.includes(".fenix-upload-"))).toEqual([]);
});

// 超过产品预算的声明必须在发起远端读取前拒绝。
test("rejects an import declaration above the one GiB budget", async () => {
  await expect(importWorkspaceFile(root, { ...importParams(), expectedSize: 1_073_741_825 })).rejects.toMatchObject({
    code: "EFBIG",
  });
  expect(await readdir(root)).toEqual([]);
});

// 执行端配置更严格的硬上限时，导入必须在读取正文前拒绝。
test("applies the caller's import size limit", async () => {
  await expect(
    importWorkspaceFile(root, importParams(), { limits: { maxBytes: 3, timeoutMs: 1000 } }),
  ).rejects.toMatchObject({ code: "EFBIG" });
  expect(await readdir(root)).toEqual([]);
});

// 配置提高硬上限后不得继续被旧的一 GiB 常量拦截，但仍须校验实际字节。
test("allows a larger declared budget while retaining length verification", async () => {
  await expect(
    importWorkspaceFile(
      root,
      { ...importParams(), expectedSize: 1_073_741_825 },
      {
        limits: { maxBytes: 2_147_483_648, timeoutMs: 1000 },
      },
    ),
  ).rejects.toMatchObject({ code: "TRANSFER_SIZE_MISMATCH" });
  expect((await readdir(root, { recursive: true })).filter((name) => name.endsWith(".bin"))).toEqual([]);
});

// 调用方的执行超时必须中断等待中的源请求，不能继续沿用固定十分钟。
test("uses the caller's execution timeout", async () => {
  let release = () => {};
  sourceGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const timer = setTimeout(release, 200);
  try {
    await expect(
      importWorkspaceFile(root, importParams(), { limits: { maxBytes: 1024, timeoutMs: 10 } }),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(await readdir(root)).toEqual([]);
  } finally {
    clearTimeout(timer);
    release();
  }
});

// 非法执行预算必须拒绝，避免计时器溢出后立即失效或得到无界大小。
test.each([
  { maxBytes: 0, timeoutMs: 1000 },
  { maxBytes: Number.MAX_SAFE_INTEGER + 1, timeoutMs: 1000 },
  { maxBytes: 1024, timeoutMs: 0 },
  { maxBytes: 1024, timeoutMs: 2_147_483_648 },
])("rejects invalid execution limits %j", async (limits) => {
  await expect(importWorkspaceFile(root, importParams(), { limits })).rejects.toMatchObject({ code: "EINVAL" });
  expect(await readdir(root)).toEqual([]);
});

// 远端错误和重定向不能泄露签名地址，也不能被当成文件保存。
test.each(["denied", "redirect"])("rejects %s without exposing a signed URL", async (path) => {
  const url = new URL(`/${path}?private-query=must-not-leak`, server.url).href;
  const error = await importWorkspaceFile(root, { ...importParams(), downloadUrl: url }).catch(
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).not.toContain("must-not-leak");
  expect((error as Error).message).not.toContain(server.url.origin);
  expect(await readdir(root)).toEqual([]);
});

// 下载对象与 HEAD 不一致时，If-Match 拒绝必须传达为可识别的源变更错误。
test("rejects a changed source object before creating the destination", async () => {
  await expect(
    importWorkspaceFile(root, { ...importParams(), expectedEtag: '"different-version"' }),
  ).rejects.toMatchObject({ code: "TRANSFER_SOURCE_CHANGED" });
  expect(await readdir(root)).toEqual([]);
});

// 导出通过有界 HTTP 请求发送源文件，响应体与源文件字节相同。
test("exports a regular workspace file with its exact length", async () => {
  await mkdir(join(root, "user"));
  await writeFile(join(root, "user/source.bin"), content);
  expect(
    await exportWorkspaceFile(root, {
      path: "user/source.bin",
      uploadUrl: new URL("/target", server.url).href,
      maxBytes: 1_073_741_824,
    }),
  ).toEqual({ name: "source.bin", size: content.byteLength });
  expect(received).toEqual(content);
});

// 导出额度同时受执行端硬上限约束，RCS 下发更大 maxBytes 不能突破本机配置。
test("enforces the execution limit when an export requests a larger budget", async () => {
  await writeFile(join(root, "source.bin"), content);
  await expect(
    exportWorkspaceFile(
      root,
      { path: "source.bin", uploadUrl: new URL("/target", server.url).href, maxBytes: 1024 },
      {
        limits: { maxBytes: 3, timeoutMs: 1000 },
      },
    ),
  ).rejects.toMatchObject({ code: "EFBIG" });
  expect(received.byteLength).toBe(0);
});

// 导出不得通过 workspace 内的软链接读取外部文件。
test("rejects exporting a symbolic link", async () => {
  const outside = `${root}-outside`;
  await writeFile(outside, content);
  try {
    await symlink(outside, join(root, "escape.bin"));
    await expect(
      exportWorkspaceFile(root, {
        path: "escape.bin",
        uploadUrl: new URL("/target", server.url).href,
        maxBytes: 1_073_741_824,
      }),
    ).rejects.toMatchObject({ code: "ELOOP" });
    expect(received.byteLength).toBe(0);
  } finally {
    await rm(outside, { force: true });
  }
});

// 分段写入中断必须撤销暂存文件，目标不能部分可见。
test("cancels a staged stream without publishing partial content", async () => {
  const controller = new AbortController();
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(reader) {
        reader.enqueue(content.subarray(0, 3));
        controller.abort();
      },
    },
    { highWaterMark: 0 },
  );
  await expect(
    writeWorkspaceFileStream(root, "user/cancel.bin", stream, {
      expectedSize: content.byteLength,
      maxBytes: content.byteLength,
      signal: controller.signal,
    }),
  ).rejects.toBeInstanceOf(Error);
  expect((await readdir(root, { recursive: true })).filter((name) => name !== "user")).toEqual([]);
});

// 暂存后父目录被换成外部链接时，提交仍只能作用于原来打开的安全目录。
test("anchors a staged import across a parent symlink replacement", async () => {
  await mkdir(join(root, "parent"));
  const outside = `${root}-directory`;
  await mkdir(outside);
  try {
    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          await rename(join(root, "parent"), join(root, "original"));
          await symlink(outside, join(root, "parent"));
          controller.enqueue(content);
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    await writeWorkspaceFileStream(root, "parent/file.bin", stream, {
      expectedSize: content.byteLength,
      maxBytes: content.byteLength,
    });
    expect(new Uint8Array(await readFile(join(root, "original/file.bin")))).toEqual(content);
    expect(await readdir(outside)).toEqual([]);
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

// 流式源文件不满足实际读取上限时必须在向消费者交付正文之前拒绝。
test("checks the source file size before exposing a read stream", async () => {
  await writeFile(join(root, "file.bin"), content);
  await expect(
    withWorkspaceFileReadStream(root, "file.bin", { maxBytes: 3 }, async () => "unreachable"),
  ).rejects.toMatchObject({ code: "EFBIG" });
});

// 超出声明大小的额外字节不得被截断后发布为成功文件。
test("does not publish an overlong staged stream", async () => {
  await expect(
    writeWorkspaceFileStream(root, "overflow.bin", source(content), {
      expectedSize: 3,
      maxBytes: content.byteLength,
    }),
  ).rejects.toMatchObject({ code: "TRANSFER_SIZE_MISMATCH" });
  expect(await readdir(root)).toEqual([]);
});

// 重启清理只移除老化的系统暂存文件，保留新暂存和普通用户文件。
test("preserves user files that resemble abandoned staging files", async () => {
  await mkdir(join(root, "user"));
  const stale = ".fenix-upload-00000000-0000-4000-8000-000000000001";
  const fresh = ".fenix-upload-00000000-0000-4000-8000-000000000002";
  await writeFile(join(root, "user", stale), "partial");
  await writeFile(join(root, "user", fresh), "active");
  await writeFile(join(root, "user", ".fenix-upload-not-a-system-file"), "keep");
  const expired = new Date(Date.now() - 25 * 60 * 60_000);
  await utimes(join(root, "user", stale), expired, expired);
  expect(await cleanupWorkspaceTransferFiles(root)).toBe(0);
  expect((await readdir(join(root, "user"))).sort()).toEqual([stale, fresh, ".fenix-upload-not-a-system-file"].sort());
});

// 并发工作区写入者替换可见暂存名时，最终发布的内容仍必须来自已校验的描述符。
test("publishes the hashed descriptor despite concurrent workspace-name replacement", async () => {
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const visible = (await readdir(root)).find((name) => name.startsWith(".fenix-upload-"));
        if (visible) {
          await rename(join(root, visible), join(root, "renamed-user-file"));
          await writeFile(join(root, visible), "forged bytes");
        }
        controller.enqueue(content);
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const result = await writeWorkspaceFileStream(root, "file.bin", stream, {
    expectedSize: content.byteLength,
    maxBytes: content.byteLength,
  });
  const actual = await readFile(join(root, "file.bin"));
  expect(actual.toString("utf8")).toBe("workspace transfer content");
  expect(createHash("sha256").update(actual).digest("hex")).toBe(result.version);
});

// 暂存清理不能遍历外部目录链接，也不能删除链接所指向的外部文件。
test("does not follow symlinks while cleaning abandoned staging files", async () => {
  const outside = `${root}-cleanup-outside`;
  await mkdir(outside);
  const stale = ".fenix-upload-00000000-0000-4000-8000-000000000003";
  await writeFile(join(outside, stale), "outside");
  const expired = new Date(Date.now() - 25 * 60 * 60_000);
  await utimes(join(outside, stale), expired, expired);
  try {
    await symlink(outside, join(root, "external"));
    await symlink(join(outside, stale), join(root, stale));
    expect(await cleanupWorkspaceTransferFiles(root)).toBe(0);
    expect(await readFile(join(outside, stale), "utf8")).toBe("outside");
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

// 大文件导入内部回收老化暂存，新暂存和用户工作区同名文件必须保留。
test("an import cleans only aged files in the service-owned staging area", async () => {
  const privateDirectory = join(dirname(root), ".fenix-transfer-staging");
  await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
  const stale = `${crypto.randomUUID()}.part`;
  const fresh = `${crypto.randomUUID()}.part`;
  try {
    await writeFile(join(privateDirectory, stale), "stale");
    await writeFile(join(privateDirectory, fresh), "in flight");
    await writeFile(join(root, stale), "user data");
    const expired = new Date(Date.now() - 25 * 60 * 60_000);
    await utimes(join(privateDirectory, stale), expired, expired);
    await importWorkspaceFile(root, importParams());
    expect(new Uint8Array(await readFile(join(root, "user/data.bin")))).toEqual(content);
    expect(await Bun.file(join(privateDirectory, stale)).exists()).toBe(false);
    expect(await readFile(join(privateDirectory, fresh), "utf8")).toBe("in flight");
    expect(await readFile(join(root, stale), "utf8")).toBe("user data");
  } finally {
    await rm(join(privateDirectory, stale), { force: true });
    await rm(join(privateDirectory, fresh), { force: true });
  }
});

// 清理已经开始后取消导入，应停止回收并释放传输名额，剩余暂存留给下一次导入。
test("cancels staging cleanup before scanning all abandoned files", async () => {
  const staging = join(dirname(root), ".fenix-transfer-staging");
  await mkdir(staging, { mode: 0o700 });
  const expired = new Date(Date.now() - 25 * 60 * 60_000);
  await Promise.all(
    Array.from({ length: 256 }, async () => {
      const path = join(staging, `${crypto.randomUUID()}.part`);
      await writeFile(path, "abandoned");
      await utimes(path, expired, expired);
    }),
  );
  const controller = new AbortController();
  const pending = importWorkspaceFile(root, importParams(), { signal: controller.signal }).catch(
    (error: unknown) => error,
  );
  try {
    let remaining = 256;
    const deadline = performance.now() + 3000;
    while (remaining === 256 && performance.now() < deadline) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      remaining = readdirSync(staging).length;
    }
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThan(256);
    controller.abort();
    expect(await pending).toMatchObject({ name: "AbortError" });
    expect((await readdir(staging)).length).toBeGreaterThan(0);
    expect(await Bun.file(join(root, "user/data.bin")).exists()).toBe(false);

    await importWorkspaceFile(root, importParams());
    expect(await readdir(staging)).toEqual([]);
    expect(new Uint8Array(await readFile(join(root, "user/data.bin")))).toEqual(content);
  } finally {
    controller.abort();
    await pending;
  }
});
