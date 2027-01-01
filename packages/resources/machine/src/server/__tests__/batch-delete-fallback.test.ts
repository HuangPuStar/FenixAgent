import { beforeEach, expect, mock, spyOn, test } from "bun:test";
import { stubDb } from "@fenix/platform-sdk/testing";
import { createAgentFileService } from "../services/agent-file-service";
import { LocalBackend } from "../services/local-file-backend";
import {
  initializeMachineModuleConfig,
  stubFileWsTransport,
  stubMachineConfig,
  stubMachineEnvironmentRecord,
} from "../testing";
import type { FileWsTransportPort } from "../transport/file-ws-port";
import { DeleteResponseLostError } from "../transport/file-ws-requests";

const environmentId = "delete-fallback-environment";
const service = createAgentFileService({ environmentId, actorId: "owner", source: "user" });
const paths = ["first.txt", "failed.txt", "later.txt"];

beforeEach(() => {
  initializeMachineModuleConfig();
  stubMachineEnvironmentRecord({ id: environmentId, organizationId: "org", userId: "owner" });
});

function useLegacyMachine(sendFileOpAndWait: FileWsTransportPort["sendFileOpAndWait"]) {
  stubDb({ select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: "legacy" }] }) }) }) });
  stubMachineConfig({ defaultMachineId: "legacy" });
  stubFileWsTransport({
    isFileWsConnected: () => true,
    getFileCapabilities: () => ({ uploadOverwrite: false, contentVersion: false }),
    sendFileOpAndWait,
  });
}

// 本地文件系统拒绝一个目标时，保留之前的成功并继续尝试后续目标。
test("本地批次在单项 EACCES 后继续", async () => {
  const remove = spyOn(LocalBackend.prototype, "delete").mockImplementation(async (_envId, path) => {
    if (path === "failed.txt") throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
  });
  try {
    const result = await service.deleteBatch(paths);
    expect(result).toMatchObject({ deleted: ["first.txt", "later.txt"], failed: [{ path: "failed.txt" }] });
    expect(remove.mock.calls.map(([, path]) => path)).toEqual(paths);
  } finally {
    remove.mockRestore();
  }
});

// 旧机器明确返回错误时继续，已发出的删除丢失回执时停止并保留未知结果。
test.each([false, true])("旧机器区分确认失败和回执丢失（%s）", async (responseLost) => {
  const send = mock(async (_machineId: string, _operation: string, params: Record<string, unknown>) => {
    if (params.path !== "failed.txt") return { status: "ok" };
    if (responseLost) throw new DeleteResponseLostError(new Error("Connection closed"));
    return { status: "error", error: "Permission denied" };
  });
  useLegacyMachine(send);
  const outcome = service.deleteBatch(paths, { opId: "fallback-batch" });
  if (responseLost) {
    await expect(outcome).rejects.toMatchObject({ type: "delete_outcome_unknown" });
  } else {
    await expect(outcome).resolves.toMatchObject({
      deleted: ["first.txt", "later.txt"],
      failed: [{ path: "failed.txt" }],
    });
  }
  expect(send.mock.calls.map(([, , params]) => params.path)).toEqual(responseLost ? paths.slice(0, 2) : paths);
});

// 即使旧节点的 stat 在取消后成功返回，也不允许接着执行任何删除。
test("取消旧机器条件批次时不发送 delete", async () => {
  const request = new AbortController();
  const statStarted = Promise.withResolvers<void>();
  const statResult = Promise.withResolvers<{ status: string; data: { size: number; modifiedAt: number } }>();
  const send = mock(
    (
      _machine: string,
      operation: string,
      _params: Record<string, unknown>,
      _timeout?: number,
      _options?: { signal?: AbortSignal },
    ) => {
      if (operation !== "stat") throw new Error(`unexpected ${operation}`);
      statStarted.resolve();
      return statResult.promise;
    },
  );
  useLegacyMachine(send);

  const outcome = service.deleteBatch(paths, { opId: "cancel-conditional-batch", ifMatch: "*" }, request.signal);
  await statStarted.promise;
  request.abort();
  statResult.resolve({ status: "ok", data: { size: 5, modifiedAt: 1000 } });

  await expect(outcome).rejects.toMatchObject({ type: "delete_outcome_unknown" });
  expect(send.mock.calls.map(([, operation]) => operation)).toEqual(["stat"]);
  expect(send.mock.calls[0]?.[4]?.signal).toBe(request.signal);
});
