import { expect, test } from "bun:test";
import { uploadComposerFiles } from "../chat/composer/composer-file-processing";

/**
 * 输入岛附件上传的行为测试。
 *
 * 来源：`packages/agent-runtime/web/__tests__/composer-file-processing.test.ts` 迁移。
 * 纯化差异：源实现直连宿主 `uploadChatFiles(envId, files)`，测试靠 mock `globalThis.fetch`
 * 同时验证请求 URL 与附件映射；包内上传改为注入端口（`UploadComposerFiles`），
 * 请求 URL 由宿主装配决定（其覆盖见 `apps/web/src/__tests__/fs-upload-url.test.ts`），
 * 包内只对「服务端返回的 path 原样进入附件」负责。
 */

// Composer 使用服务端返回的权威 workspace 相对路径，避免文件重命名后消息引用失效。
test("uses uploaded workspace paths in chat attachments", async () => {
  const uploaded: File[][] = [];
  // 服务端返回的 path 与本地按文件名拼接的结果不同，确保附件用的是服务端权威路径
  const upload = async (files: File[]) => {
    uploaded.push(files);
    return [{ name: "SKILL.md", path: "user/2026/SKILL.md" }];
  };

  const attachments = await uploadComposerFiles([new File(["content"], "SKILL.md")], upload);

  expect(uploaded.length).toBe(1);
  expect(uploaded[0]?.map((file) => file.name)).toEqual(["SKILL.md"]);
  expect(attachments).toEqual([{ name: "SKILL.md", path: "user/2026/SKILL.md" }]);
});

// 普通附件允许多个大文件依次进入宿主统一分流，不受旧合计 92MiB 门槛阻拦。
test("普通附件接受 1GiB 文件且不限制合计大小", async () => {
  const files = ["a.bin", "b.bin"].map((name) => ({ name, size: 1024 * 1024 * 1024 }) as File);
  const result = await uploadComposerFiles(files, async (batch) =>
    batch.map((file) => ({ name: file.name, path: `user/${file.name}` })),
  );
  expect(result.map((file) => file.path)).toEqual(["user/a.bin", "user/b.bin"]);
  await expect(
    uploadComposerFiles([{ name: "too-big.bin", size: 1024 * 1024 * 1024 + 1 } as File], async () => []),
  ).rejects.toThrow("chatComposer.fileTooLarge");
});

// 同名大文件被拒绝时应给出可翻译的改名提示，不让聊天只显示通用上传失败。
test("普通附件冲突映射改名提示并保留原始原因", async () => {
  const cause = Object.assign(new Error("already exists"), { code: "path_conflict" });
  await expect(
    uploadComposerFiles([new File(["x"], "a.txt")], async () => {
      throw cause;
    }),
  ).rejects.toMatchObject({ message: "chatComposer.renameRequired", cause });
});
