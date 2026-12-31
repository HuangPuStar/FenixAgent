import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleFileOp, setZipBeforeSpawnHookForTest } from "../client/file-operations.js";
import { SessionManager } from "../client/session-manager.js";
import { initRegistry, registerWorkspace } from "../client/workspace-registry.js";
import { createAcpClient, type ServerConfig } from "../server.js";

class InMemoryWebSocket {
  static instances: InMemoryWebSocket[] = [];
  static remainingFileWsConstructionFailures = 0;

  readyState = 0;
  sent: string[] = [];
  closeCalls = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void | Promise<void>) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;

  constructor(readonly url: string) {
    if (url.includes("/acp/file-ws") && InMemoryWebSocket.remainingFileWsConstructionFailures > 0) {
      InMemoryWebSocket.remainingFileWsConstructionFailures--;
      throw new Error("simulated file-ws construction failure");
    }
    InMemoryWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closeCalls++;
    this.readyState = 3;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }

  message(data: string) {
    return this.onmessage?.(new MessageEvent("message", { data }));
  }

  error(): void {
    this.onerror?.(new Event("error"));
  }

  closed(): void {
    this.readyState = 3;
    this.onclose?.(new CloseEvent("close", { code: 1000 }));
  }
}

const config: ServerConfig = {
  port: 9315,
  host: "127.0.0.1",
  command: "opencode",
  args: [],
  cwd: "/tmp/acp-link-round68-no-server",
  rcsUrl: "ws://registry.invalid",
  machineId: "mach-round68",
};

const webSocketDescriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
const setTimeoutDescriptor = Object.getOwnPropertyDescriptor(globalThis, "setTimeout");
const clearTimeoutDescriptor = Object.getOwnPropertyDescriptor(globalThis, "clearTimeout");
const setIntervalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "setInterval");
const clearIntervalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "clearInterval");

let timeoutCallbacks = new Map<number, () => void>();
let intervalCallbacks = new Map<number, () => void>();
let nextTimerId = 0;
let handles: Array<{ close(): void }> = [];
const temporaryDirectories: string[] = [];
let restoreSessionSend = () => {};

function restoreGlobal(name: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) {
    Object.defineProperty(globalThis, name, descriptor);
  } else {
    Reflect.deleteProperty(globalThis, name);
  }
}

async function waitForSockets(count: number): Promise<void> {
  for (let attempt = 0; attempt < 100 && InMemoryWebSocket.instances.length < count; attempt++) {
    await Bun.sleep(1);
  }
  expect(InMemoryWebSocket.instances).toHaveLength(count);
}

function runIntervals(): void {
  for (const callback of intervalCallbacks.values()) callback();
}

describe("createAcpClient round 68 离线生命周期分支", () => {
  beforeEach(() => {
    // 本组只验证文件通道生命周期，避免聊天转发启动外部 Agent 进程。
    const sessionSend = spyOn(SessionManager.prototype, "sendData").mockResolvedValue(true);
    restoreSessionSend = () => sessionSend.mockRestore();
    InMemoryWebSocket.instances = [];
    InMemoryWebSocket.remainingFileWsConstructionFailures = 0;
    timeoutCallbacks = new Map();
    intervalCallbacks = new Map();
    nextTimerId = 0;
    handles = [];
    Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: InMemoryWebSocket });
    Object.defineProperty(globalThis, "setTimeout", {
      configurable: true,
      value: (callback: () => void) => {
        const id = ++nextTimerId;
        timeoutCallbacks.set(id, callback);
        return id;
      },
    });
    Object.defineProperty(globalThis, "clearTimeout", {
      configurable: true,
      value: (id: number) => timeoutCallbacks.delete(id),
    });
    Object.defineProperty(globalThis, "setInterval", {
      configurable: true,
      value: (callback: () => void) => {
        const id = ++nextTimerId;
        intervalCallbacks.set(id, callback);
        return id;
      },
    });
    Object.defineProperty(globalThis, "clearInterval", {
      configurable: true,
      value: (id: number) => intervalCallbacks.delete(id),
    });
  });

  afterEach(async () => {
    restoreSessionSend();
    for (const handle of handles) handle.close();
    setZipBeforeSpawnHookForTest();
    await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
    restoreGlobal("WebSocket", webSocketDescriptor);
    restoreGlobal("setTimeout", setTimeoutDescriptor);
    restoreGlobal("clearTimeout", clearTimeoutDescriptor);
    restoreGlobal("setInterval", setIntervalDescriptor);
    restoreGlobal("clearInterval", clearIntervalDescriptor);
  });

  // 注册完成后主通道与文件通道都必须按各自协议发送保活帧。
  test("主通道和文件通道发送保活帧", async () => {
    handles.push(createAcpClient(config));
    await waitForSockets(1);
    const mainSocket = InMemoryWebSocket.instances[0];
    if (!mainSocket) throw new Error("main socket was not created");
    mainSocket.open();
    await mainSocket.message(
      '{"type":"registered","protocol_version":2,"server_epoch":"epoch-test","clean_slate_required":true}',
    );
    const fileSocket = InMemoryWebSocket.instances[1];
    if (!fileSocket) throw new Error("file socket was not created");
    fileSocket.open();

    runIntervals();

    expect(mainSocket.sent.map((message) => JSON.parse(message))).toContainEqual({ type: "heartbeat" });
    expect(fileSocket.sent.map((message) => JSON.parse(message))).toContainEqual({ type: "keep_alive" });
  });

  // 清场确认前收到旧代回执会触发主服务关闭新连接，即使只是取消准备产生的失败回执。
  test("重连取消旧 prepare 时，新连接先确认清场并恢复文件通道", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "acp-reconnect-"));
    temporaryDirectories.push(cwd);
    handles.push(createAcpClient({ ...config, cwd }));
    const registered = (epoch: string) =>
      JSON.stringify({
        type: "registered",
        protocol_version: 2,
        server_epoch: epoch,
        clean_slate_required: true,
      });
    const first = InMemoryWebSocket.instances[0]!;
    first.open();
    await first.message(registered("previous"));
    const preparing = first.message(
      JSON.stringify({
        type: "prepare",
        instance_uid: "test",
        instance_id: "test",
        runtime_generation: 1,
        server_epoch: "previous",
        engine_type: "peri",
        request_id: "old-prepare",
        launch_spec: {
          organizationId: "org",
          userId: "user",
          environmentId: "env",
          env: {},
          agent: { name: "test" },
          skills: [],
          mcpServers: [],
        },
      }),
    );
    first.closed();
    timeoutCallbacks.get(nextTimerId)?.();
    const second = InMemoryWebSocket.instances[2]!;
    second.open();
    await second.message(registered("next"));
    await preparing;
    expect(second.sent.map((frame) => JSON.parse(frame).type)).toEqual(["register", "clean_slate_confirmed"]);
    expect(InMemoryWebSocket.instances[3]?.url).toContain("/acp/file-ws");
  });

  // 主通道意外断开时必须关闭文件通道并清理两个通道的保活定时器。
  test("主通道关闭会清理文件通道和保活定时器", async () => {
    handles.push(createAcpClient(config));
    await waitForSockets(1);
    const mainSocket = InMemoryWebSocket.instances[0];
    if (!mainSocket) throw new Error("main socket was not created");
    mainSocket.open();
    await mainSocket.message(
      '{"type":"registered","protocol_version":2,"server_epoch":"epoch-test","clean_slate_required":true}',
    );
    const fileSocket = InMemoryWebSocket.instances[1];
    if (!fileSocket) throw new Error("file socket was not created");
    fileSocket.open();

    mainSocket.closed();

    expect(fileSocket.closeCalls).toBe(1);
    expect(intervalCallbacks.size).toBe(0);
    expect(timeoutCallbacks.size).toBe(1);
  });

  // Node.js 连接失败可能只触发 error；文件通道必须仍然安排重连，且重复 close 不得重复调度。
  test("文件通道仅触发 error 时仍会重连", async () => {
    handles.push(createAcpClient(config));
    await waitForSockets(1);
    const mainSocket = InMemoryWebSocket.instances[0];
    if (!mainSocket) throw new Error("main socket was not created");
    await mainSocket.message(
      '{"type":"registered","protocol_version":2,"server_epoch":"epoch-test","clean_slate_required":true}',
    );
    const fileSocket = InMemoryWebSocket.instances[1];
    if (!fileSocket) throw new Error("file socket was not created");

    fileSocket.error();
    fileSocket.closed();

    expect(timeoutCallbacks.size).toBe(1);

    const [reconnect] = timeoutCallbacks.values();
    reconnect?.();

    expect(InMemoryWebSocket.instances).toHaveLength(3);
  });

  // 聊天连接不能重建正常或正在连接的文件通道，否则会误取消独立文件操作。
  test.each([0, 1])("chat relay connect 保留状态 %i 的文件通道", async (readyState) => {
    handles.push(createAcpClient(config));
    await waitForSockets(1);
    const mainSocket = InMemoryWebSocket.instances[0];
    if (!mainSocket) throw new Error("main socket was not created");
    await mainSocket.message(
      '{"type":"registered","protocol_version":2,"server_epoch":"epoch-test","clean_slate_required":true}',
    );
    const fileSocket = InMemoryWebSocket.instances[1];
    if (!fileSocket) throw new Error("file socket was not created");
    if (readyState === 1) fileSocket.open();

    mainSocket.message(
      '{"type":"relay","instance_id":"inst-1","instance_uid":"inst-1","runtime_generation":1,"server_epoch":"epoch-test","session_id":"ses-1","payload":{"type":"connect"}}',
    );

    expect(timeoutCallbacks.size).toBe(0);
    expect(fileSocket.closeCalls).toBe(0);
    expect(InMemoryWebSocket.instances).toHaveLength(2);
  });

  // 关闭整个客户端仍应取消文件操作，不能被聊天连接保护绕过。
  test("主动 close 会取消在途 ZIP", async () => {
    const registryRoot = await mkdtemp(join(tmpdir(), "acp-link-server-registry-"));
    const workspace = await mkdtemp(join(tmpdir(), "acp-link-server-workspace-"));
    temporaryDirectories.push(registryRoot, workspace);
    await initRegistry(registryRoot);
    await mkdir(join(workspace, "docs"));
    await writeFile(join(workspace, "docs", "note.txt"), "safe");
    const environmentId = `env-${crypto.randomUUID()}`;
    await registerWorkspace(environmentId, workspace);

    let enterHook!: () => void;
    let releaseHook!: () => void;
    const entered = new Promise<void>((resolve) => (enterHook = resolve));
    const release = new Promise<void>((resolve) => (releaseHook = resolve));
    setZipBeforeSpawnHookForTest(async () => {
      enterHook();
      await release;
    });

    const handle = createAcpClient({ ...config, cwd: registryRoot });
    handles.push(handle);
    await waitForSockets(1);
    const mainSocket = InMemoryWebSocket.instances[0];
    if (!mainSocket) throw new Error("main socket was not created");
    await mainSocket.message(
      '{"type":"registered","protocol_version":2,"server_epoch":"epoch-test","clean_slate_required":true}',
    );
    const operation = handleFileOp({
      type: "file_op",
      request_id: "zip-close",
      operation: "zip",
      params: { path: "docs", environmentId },
    });
    await entered;

    handle.close();
    releaseHook();

    await expect(operation).resolves.toMatchObject({ status: "error", error: "ZIP operation cancelled" });
  });

  // 打开聊天不拥有文件操作生命周期，进行中的文件操作应继续完成。
  test("chat relay connect 不取消在途 ZIP", async () => {
    const registryRoot = await mkdtemp(join(tmpdir(), "acp-link-reconnect-registry-"));
    const workspace = await mkdtemp(join(tmpdir(), "acp-link-reconnect-workspace-"));
    temporaryDirectories.push(registryRoot, workspace);
    await initRegistry(registryRoot);
    await mkdir(join(workspace, "docs"));
    await writeFile(join(workspace, "docs", "note.txt"), "safe");
    const environmentId = `env-${crypto.randomUUID()}`;
    await registerWorkspace(environmentId, workspace);

    let enterHook!: () => void;
    let releaseHook!: () => void;
    const entered = new Promise<void>((resolve) => (enterHook = resolve));
    const release = new Promise<void>((resolve) => (releaseHook = resolve));
    setZipBeforeSpawnHookForTest(async () => {
      enterHook();
      await release;
    });

    handles.push(createAcpClient({ ...config, cwd: registryRoot }));
    await waitForSockets(1);
    const mainSocket = InMemoryWebSocket.instances[0];
    if (!mainSocket) throw new Error("main socket was not created");
    await mainSocket.message(
      '{"type":"registered","protocol_version":2,"server_epoch":"epoch-test","clean_slate_required":true}',
    );
    const operation = handleFileOp({
      type: "file_op",
      request_id: "zip-reconnect",
      operation: "zip",
      params: { path: "docs", environmentId },
    });
    await entered;

    mainSocket.message(
      '{"type":"relay","instance_id":"inst-1","instance_uid":"inst-1","runtime_generation":1,"server_epoch":"epoch-test","session_id":"ses-1","payload":{"type":"connect"}}',
    );
    releaseHook();

    await expect(operation).resolves.toMatchObject({ status: "ok" });
  });

  // 删除与重命名可跨重连完成，提交事件和原请求响应具有不同的连接归属。
  test.each(["delete", "rename"] as const)("重连后完成的 %s 通知发送到新 file-ws", async (operation) => {
    const registryRoot = await mkdtemp(join(tmpdir(), "acp-link-delete-registry-"));
    const workspace = await mkdtemp(join(tmpdir(), "acp-link-delete-reconnect-"));
    temporaryDirectories.push(registryRoot, workspace);
    const environmentId = `env-${crypto.randomUUID()}`;
    const directory = join(workspace, "docs");
    await mkdir(directory);
    await writeFile(join(directory, "note.txt"), "delete");
    handles.push(createAcpClient({ ...config, cwd: registryRoot }));
    await waitForSockets(1);
    await InMemoryWebSocket.instances[0]!.message(
      JSON.stringify({
        type: "registered",
        machine_id: config.machineId,
        protocol_version: 2,
        server_epoch: "epoch-test",
        clean_slate_required: true,
      }),
    );
    await registerWorkspace(environmentId, workspace);

    const request = {
      type: "file_op",
      request_id: `${operation}-original`,
      op_id: `${operation}-reconnect`,
      operation,
      params:
        operation === "delete"
          ? { path: "docs", environmentId, ifMatch: "*" }
          : { oldPath: "docs", newPath: "archive", environmentId },
    };
    const oldSocket = InMemoryWebSocket.instances[1]!;
    oldSocket.open();
    const pending = oldSocket.message(JSON.stringify(request));
    // 在文件操作完成前同步替换连接，避免依赖目录大小或计时等待。
    oldSocket.closed();
    const [reconnect] = timeoutCallbacks.values();
    reconnect?.();
    const newSocket = InMemoryWebSocket.instances[2]!;
    newSocket.open();
    await newSocket.message('{"type":"registered"}');
    await pending;

    expect(oldSocket.sent.map((frame) => JSON.parse(frame).type)).toEqual(["register"]);
    expect(newSocket.sent.map((frame) => JSON.parse(frame))).toMatchObject([
      { type: "register", machine_id: config.machineId, capabilities: { conditionalDelete: true } },
      {
        type: "file_changed",
        kind: operation,
        path: "docs",
        environment_id: environmentId,
        ...(operation === "rename" ? { to: "archive" } : {}),
      },
    ]);
    if (operation === "rename") {
      expect(await Bun.file(join(workspace, "archive", "note.txt")).text()).toBe("delete");
      return;
    }

    await mkdir(directory);
    const rebuilt = join(directory, "replacement.txt");
    await writeFile(rebuilt, "keep");
    await newSocket.message(JSON.stringify({ ...request, request_id: "delete-retry" }));
    expect(newSocket.sent.map((frame) => JSON.parse(frame))).toMatchObject([
      { type: "register" },
      { type: "file_changed", kind: "delete" },
      { type: "file_op_result", request_id: "delete-retry", status: "ok" },
    ]);
    expect(await Bun.file(rebuilt).text()).toBe("keep");
  });

  // 真正断开的文件通道仍应通过聊天连接立即恢复，而不等待退避计时器。
  test("chat relay connect 立即恢复已断开的文件通道", async () => {
    handles.push(createAcpClient(config));
    await waitForSockets(1);
    const mainSocket = InMemoryWebSocket.instances[0]!;
    await mainSocket.message(
      '{"type":"registered","protocol_version":2,"server_epoch":"epoch-test","clean_slate_required":true}',
    );
    InMemoryWebSocket.instances[1]!.closed();
    expect(timeoutCallbacks.size).toBe(1);
    mainSocket.message(
      '{"type":"relay","instance_id":"inst-1","instance_uid":"inst-1","runtime_generation":1,"server_epoch":"epoch-test","session_id":"ses-1","payload":{"type":"connect"}}',
    );
    expect(timeoutCallbacks.size).toBe(0);
    expect(InMemoryWebSocket.instances).toHaveLength(3);
    expect(InMemoryWebSocket.instances[2]?.url).toContain("/acp/file-ws");
  });

  // 文件通道构造异常时也必须进入退避重连，避免 sandbox 重启窗口永久失联。
  test("文件通道构造失败时仍会重连", async () => {
    InMemoryWebSocket.remainingFileWsConstructionFailures = 1;
    handles.push(createAcpClient(config));
    await waitForSockets(1);
    const mainSocket = InMemoryWebSocket.instances[0];
    if (!mainSocket) throw new Error("main socket was not created");

    await mainSocket.message(
      '{"type":"registered","protocol_version":2,"server_epoch":"epoch-test","clean_slate_required":true}',
    );

    expect(timeoutCallbacks.size).toBe(1);

    const [reconnect] = timeoutCallbacks.values();
    reconnect?.();

    expect(InMemoryWebSocket.instances).toHaveLength(2);
    expect(InMemoryWebSocket.instances[1]?.url).toContain("/acp/file-ws");
  });

  // machineId 已在启动配置中提供时，关闭必须关闭立即创建的主连接且不再安排重连。
  test("关闭后不再重连", async () => {
    const handle = createAcpClient(config);
    handle.close();
    handles.push(handle);

    await Bun.sleep(5);

    expect(InMemoryWebSocket.instances).toHaveLength(1);
    expect(InMemoryWebSocket.instances[0]?.closeCalls).toBe(1);
    expect(timeoutCallbacks.size).toBe(0);
  });
});
