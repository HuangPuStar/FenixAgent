import { expect, test } from "bun:test";
import { isAuthorizedFilePreview } from "../api/fs";

// 只有文件 HEAD 的明确授权标志能签发“可打开文件”，普通成功响应不够。
test("only accepts the file preview route proof", () => {
  const headers = { "x-fenix-preview-proof": "authorized-file-v1" };
  expect(isAuthorizedFilePreview(new Response(null, { status: 200, headers }))).toBe(true);
  expect(isAuthorizedFilePreview(new Response(null, { status: 200 }))).toBe(false);
  expect(isAuthorizedFilePreview(new Response(null, { status: 204, headers }))).toBe(false);
  expect(isAuthorizedFilePreview(new Response(null, { status: 403, headers }))).toBe(false);
  expect(isAuthorizedFilePreview(new Response(null, { status: 404 }))).toBe(false);
});
