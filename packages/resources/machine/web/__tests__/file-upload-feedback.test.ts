import { expect, test } from "bun:test";
import { ApiError } from "@fenix/web-runtime/api/request";
import { createInstance } from "i18next";
import { MACHINE_NS, machineResources } from "../i18n";
import { getFileUploadErrorMessage } from "../lib/file-operation-errors";

const i18n = createInstance();
await i18n.init({
  lng: "en",
  initAsync: false,
  interpolation: { escapeValue: false },
  resources: { en: { [MACHINE_NS]: machineResources.en } },
});
const t = i18n.getFixedT("en", MACHINE_NS);

// 已有完整回执时报告确认的成功数和未执行数，失败文件使用 workspace 相对路径。
test("完整上传失败明细显示数量和失败文件", () => {
  const error = new ApiError("disk full", "disk_full", {
    completedFiles: [{ name: "a.txt", path: "a.txt", size: 1 }],
    failedFile: "user/b.bin",
    remainingFiles: ["c.txt", "d.txt"],
  });
  const message = getFileUploadErrorMessage(error, t);
  expect(message).toContain("disk full");
  expect(message).toContain("user/b.bin");
  expect(message).toContain("Uploaded 1 file(s)");
  expect(message).toContain("2 not attempted");
  expect(message).not.toContain("unknown");
});

// 缺失或畸形回执不能伪造完成数量，沿用已有不确定结果提示。
test.each([
  undefined,
  {},
  { completedFiles: [], failedFile: "b.bin" },
  { completedFiles: [null], failedFile: "b.bin", remainingFiles: [] },
])("不完整上传回执保留未知结果语义 %#", (data) => {
  expect(getFileUploadErrorMessage(new ApiError("connection lost", "NETWORK_ERROR", data), t)).toBe(
    "connection lost Some files may already have been uploaded; the exact number is unknown. The file list has been refreshed.",
  );
});

// complete 回执丢失时只报此前确认完成的文件，当前文件须刷新确认，不能误报为失败。
test("上传结果未知时显示确认数量与待核实文件", () => {
  const message = getFileUploadErrorMessage(
    new ApiError("connection lost", "NETWORK_ERROR", {
      completedFiles: [{ path: "a.bin" }],
      uncertainFiles: ["user/b.bin"],
      remainingFiles: ["c.bin"],
    }),
    t,
  );
  expect(message).toContain("user/b.bin");
  expect(message).toContain("result is unknown");
  expect(message).toContain("Confirmed uploaded 1 file(s)");
  expect(message).toContain("1 not attempted");
  expect(message).toContain("Refresh");
  expect(message).not.toContain("Failed file");
});

// 多文件批次丢失回执后，提示必须列出该批全部待核实文件。
test("多文件未知结果显示全部路径和前后批数量", () => {
  const message = getFileUploadErrorMessage(
    new ApiError("connection lost", "NETWORK_ERROR", {
      completedFiles: [{ path: "a.bin" }],
      uncertainFiles: ["user/b.bin", "user/c.bin"],
      remainingFiles: ["d.bin"],
    }),
    t,
  );
  expect(message).toContain("user/b.bin");
  expect(message).toContain("user/c.bin");
  expect(message).toContain("Confirmed uploaded 1 file(s)");
  expect(message).toContain("1 not attempted");
  expect(message).not.toContain("Failed file");
});
