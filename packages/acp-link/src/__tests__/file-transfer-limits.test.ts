import { describe, expect, test } from "bun:test";
import { parseFileTransferLimits } from "../client/file-transfer-config";

describe("ACP file transfer limit parser", () => {
  // 缺省值必须保留既有 1 GiB 与十分钟执行预算。
  test("uses the existing transfer defaults when neither variable is set", () => {
    expect(parseFileTransferLimits({})).toEqual({ maxBytes: 1_073_741_824, timeoutMs: 600_000 });
  });

  // 单独设置容量不能改变超时默认值。
  test("overrides the byte limit independently", () => {
    expect(parseFileTransferLimits({ ACP_FILE_TRANSFER_MAX_SIZE_MB: "2048" })).toEqual({
      maxBytes: 2_147_483_648,
      timeoutMs: 600_000,
    });
  });

  // 单独设置超时不能改变容量默认值。
  test("overrides the timeout independently", () => {
    expect(parseFileTransferLimits({ ACP_FILE_TRANSFER_TIMEOUT_SECONDS: "1200" })).toEqual({
      maxBytes: 1_073_741_824,
      timeoutMs: 1_200_000,
    });
  });

  // 允许精确数值和定时器协议边界内的最大值，不能加入第二份业务上限。
  test("accepts the highest safe numeric and timer boundaries", () => {
    expect(
      parseFileTransferLimits({
        ACP_FILE_TRANSFER_MAX_SIZE_MB: "8589934591",
        ACP_FILE_TRANSFER_TIMEOUT_SECONDS: "2147483",
      }),
    ).toEqual({ maxBytes: 9_007_199_253_692_416, timeoutMs: 2_147_483_000 });
  });
});
