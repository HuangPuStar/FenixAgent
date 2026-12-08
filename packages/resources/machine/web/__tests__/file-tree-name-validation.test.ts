import { describe, expect, test } from "bun:test";

import { getFileTreeNameByteLength, isValidFileTreeBasename } from "../hooks/use-file-tree-input-dialog";

describe("getFileTreeNameByteLength", () => {
  // 字节数而非字符数是服务端 NAME_MAX 的契约：中文名 1 字符占 3 字节。
  test("按 UTF-8 字节计数（中文与 ASCII 口径不同）", () => {
    expect(getFileTreeNameByteLength("abc")).toBe(3);
    expect(getFileTreeNameByteLength("文件")).toBe(6);
  });

  // 先 trim 再校验的口径要在长度上也一致：调用方传的是未修剪的原串。
  test("空串为 0 字节", () => {
    expect(getFileTreeNameByteLength("")).toBe(0);
  });
});

describe("isValidFileTreeBasename", () => {
  // 常规文件名（含中文与空格）必须放行，否则重命名在主路径上先失败。
  test("普通文件名合法", () => {
    expect(isValidFileTreeBasename("foo.ts")).toBe(true);
    expect(isValidFileTreeBasename(" 新 文件.txt ")).toBe(true);
  });

  // 空值、路径分隔符、NUL 与相对目录记号都是服务端会拒绝的形态，这里必须同样拒绝。
  test("空值、斜杠、NUL、点目录记号都非法", () => {
    for (const value of ["", "   ", "a/b", "a\0b", ".", ".."]) {
      expect(isValidFileTreeBasename(value)).toBe(false);
    }
  });

  // 边界取 UTF-8 字节数：255 字节放行、256 字节拒绝（中文按 3 字节计算）。
  test("255 字节为上限，超出即非法", () => {
    expect(isValidFileTreeBasename("a".repeat(255))).toBe(true);
    expect(isValidFileTreeBasename("a".repeat(256))).toBe(false);
    expect(isValidFileTreeBasename("文".repeat(85))).toBe(true);
    expect(isValidFileTreeBasename("文".repeat(86))).toBe(false);
  });
});
