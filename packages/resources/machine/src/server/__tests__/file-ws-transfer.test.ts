import { afterEach, beforeEach, expect, test } from "bun:test";
import { initializeMachineModuleConfig } from "../testing";
import { isNonRetryableOperation } from "../transport/file-op-retry";
import {
  closeAllFileWsConnections,
  getFileCapabilities,
  handleFileWsOpen,
  handleFileWsRegister,
} from "../transport/file-ws-handler";
import {
  DeleteResponseLostError,
  pendingRequestCount,
  rejectPendingForWsId,
  sendFileOpAndWait,
} from "../transport/file-ws-requests";

beforeEach(() => initializeMachineModuleConfig());
afterEach(closeAllFileWsConnections);

function connect(supported = true) {
  const frames: Array<Record<string, unknown>> = [];
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      frames.push(JSON.parse(String(data)));
    },
    close() {},
  };
  handleFileWsOpen(ws, "transfer-ws");
  handleFileWsRegister("transfer-ws", { machine_id: "transfer-machine", capabilities: { s3Transfer: supported } });
  return frames;
}

// 搬运不能自动重发，否则丢失回执后可能再次占用流或提交文件。
test.each(["import_file", "export_file", "delete_batch"])("%s never retries automatically", (operation) => {
  expect(isNonRetryableOperation(operation)).toBe(true);
});

// 注册能力只对当前连接生效，旧机器不应继承上一连接的大文件能力。
test("S3 transfer capability follows the current live registration", () => {
  connect();
  expect(getFileCapabilities("transfer-machine")).toMatchObject({ s3Transfer: true });
  handleFileWsRegister("transfer-ws", { machine_id: "transfer-machine" });
  expect(getFileCapabilities("transfer-machine").s3Transfer).not.toBe(true);
});

// 只有当前连接声明支持时才可在机器端检查删除条件。
test("conditional delete capability is scoped to the live registration", () => {
  connect();
  handleFileWsRegister("transfer-ws", {
    machine_id: "transfer-machine",
    capabilities: { conditionalDelete: true, batchDelete: true },
  });
  expect(getFileCapabilities("transfer-machine")).toMatchObject({ conditionalDelete: true, batchDelete: true });
  handleFileWsRegister("transfer-ws", { machine_id: "transfer-machine" });
  expect(getFileCapabilities("transfer-machine").conditionalDelete).toBeUndefined();
  expect(getFileCapabilities("transfer-machine").batchDelete).toBeUndefined();
});

// 取消和超时必须通知执行端中止流，同时立即释放 pending 槽位。
test.each([
  "import_file",
  "export_file",
  "delete_batch",
])("%s cancellation releases the stream and pending slot", async (operation) => {
  const frames = connect();
  const controller = new AbortController();
  const pending = sendFileOpAndWait("transfer-machine", operation, { environmentId: "env" }, 1000, {
    signal: controller.signal,
  });
  const requestId = frames.find((frame) => frame.type === "file_op")?.request_id;
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(frames).toContainEqual({ type: "file_op_cancel", request_id: requestId });
  expect(pendingRequestCount()).toBe(0);
});

// 换链、断连与停机均要通知执行端，避免后台继续写入已取消的文件。
test.each(["import_file", "export_file"])("%s connection rejection emits cancellation", async (operation) => {
  const frames = connect();
  const pending = sendFileOpAndWait("transfer-machine", operation, { environmentId: "env" }, 1000);
  const requestId = frames.find((frame) => frame.type === "file_op")?.request_id;
  rejectPendingForWsId("transfer-ws", new Error("Connection closed"));
  await expect(pending).rejects.toThrow("Connection closed");
  expect(frames).toContainEqual({ type: "file_op_cancel", request_id: requestId });
  expect(pendingRequestCount()).toBe(0);
});

// 超时不得留下执行端后台传输，也不能自动重试新的 request_id。
test.each([
  "import_file",
  "export_file",
  "delete_batch",
])("%s timeout cancels once without retry", async (operation) => {
  const frames = connect();
  await expect(sendFileOpAndWait("transfer-machine", operation, { environmentId: "env" }, 5)).rejects.toThrow(
    "file_op timeout",
  );
  const operations = frames.filter((frame) => frame.type === "file_op");
  expect(operations).toHaveLength(1);
  expect(frames).toContainEqual({ type: "file_op_cancel", request_id: operations[0]?.request_id });
  expect(pendingRequestCount()).toBe(0);
});

// 主服务关闭先通知执行端停止流，再清理所有 pending 与连接。
test.each([
  "import_file",
  "export_file",
])("%s shutdown cancels the transfer and releases pending", async (operation) => {
  const frames = connect();
  const pending = sendFileOpAndWait("transfer-machine", operation, { environmentId: "env" }, 1000);
  const requestId = frames.find((frame) => frame.type === "file_op")?.request_id;
  closeAllFileWsConnections();
  await expect(pending).rejects.toThrow("server shutdown");
  expect(frames).toContainEqual({ type: "file_op_cancel", request_id: requestId });
  expect(pendingRequestCount()).toBe(0);
});

// 单帧删除已发出却没有回执时，批量调用方必须能与机器明确返回的错误区分。
test("逐条删除超时与断线均标记为回执丢失", async () => {
  const frames = connect();
  await expect(sendFileOpAndWait("transfer-machine", "delete", { path: "first.txt" }, 5)).rejects.toBeInstanceOf(
    DeleteResponseLostError,
  );
  const second = sendFileOpAndWait("transfer-machine", "delete", { path: "second.txt" });
  expect(frames.filter((frame) => frame.type === "file_op")).toHaveLength(2);
  rejectPendingForWsId("transfer-ws", new Error("Connection closed"));
  await expect(second).rejects.toBeInstanceOf(DeleteResponseLostError);
  expect(pendingRequestCount()).toBe(0);
});
