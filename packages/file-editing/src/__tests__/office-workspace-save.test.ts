import { afterEach, expect, test } from "bun:test";
import { EDITING_DEFAULTS, type EditingClient, EditingError } from "../../contracts";
import { EditingStore } from "../../web/hooks/editing-store";
import { saveCallback, scope, setup, signed, urls } from "./editing-service-fixture";

const first = "folder/a.docx";
const second = "folder/b.docx";
const stores: EditingStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.suspend();
});

async function workspace() {
  const fixture = setup();
  const { service } = fixture;
  const unavailable = async (): Promise<never> => {
    throw new Error("Unexpected file operation");
  };
  const client: EditingClient = {
    capabilities: unavailable,
    readText: unavailable,
    saveText: unavailable,
    openOffice: ({ path }) => service.open(scope, path),
    getSession: (id) => service.status(scope, id),
    saveOffice: (id, opId) => service.save(scope, id, opId),
    overwriteOffice: (id) => service.overwrite(scope, id),
    closeOffice: (id) => service.close(scope, id),
    discardOffice: (id, _signal, sequence) => service.discard(scope, id, sequence),
    cancelOfficeRefresh: (id, sequence) => service.cancelRefresh(scope, id, sequence),
  };
  const store = new EditingStore(client);
  stores.push(store);
  store.connect(scope.environmentId);
  await store.ensureLoaded(first, "office");
  store.registerOfficeSave(first, async () => true);
  const session = store.buffer(first)?.session;
  if (!session) throw new Error("Missing Office session");
  return { store, client, session, fixture };
}

// 丢失保存命令响应后，覆盖回执必须只确认真正写入的操作和编辑代次。
test.each(["same", "newer", "other"] as const)("lost save response followed by overwrite (%s)", async (mode) => {
  const { store, client, session, fixture } = await workspace();
  fixture.change("external");
  client.saveOffice = async (id, opId) => {
    const { saveId } = await fixture.service.save(scope, id, mode === "other" ? "another-operation" : opId);
    await saveCallback(fixture, session, saveId);
    throw new EditingError("unavailable", "Response lost");
  };
  store.markOfficeDirty(first, true);
  expect(await store.save(first)).toBe(false);
  await store.refreshOffice(first);
  expect(store.buffer(first)?.conflict).toBe(true);
  if (mode === "newer") store.markOfficeDirty(first, true);
  expect(await store.overwrite(first)).toBe(true);
  expect(fixture.content()).toBe("edited");
  expect(fixture.commands).toHaveLength(1);
  expect(store.buffer(first)).toMatchObject({ dirty: mode !== "same", conflict: false, saving: false });
  if (mode === "same") {
    const closing = store.requestClose(first);
    expect(store.getSnapshot().guard).toBeNull();
    expect(await closing).toBe(true);
  }
});

// 关闭请求发出后才到达的编辑事件必须可由真实服务保存，不能只在模拟客户端成功。
test.each(["close", "refresh"])("late Office edit can be explicitly committed during %s", async (action) => {
  const { store, client, session, fixture } = await workspace();
  const prompted = new Promise<void>((resolve) => {
    const stop = store.subscribe(() => {
      if (!store.getSnapshot().guard) return;
      stop();
      resolve();
    });
  });
  const closing = action === "close" ? store.requestClose(first) : store.requestReload(first);
  store.markOfficeDirty(first, true);
  await prompted;
  expect(store.getSnapshot().guard?.paths).toEqual([first]);
  expect((await fixture.service.status(scope, session.id)).state).toBe(action === "close" ? "closing" : "editing");
  client.saveOffice = async (id, opId) => {
    const receipt = await fixture.service.save(scope, id, opId);
    expect(await saveCallback(fixture, session, receipt.saveId)).toEqual({ error: 0 });
    return receipt;
  };
  await store.resolveGuard("save");
  expect(store.getSnapshot().guard).toBeNull();
  expect(await closing).toBe(true);
  expect(fixture.content()).toBe("edited");
  expect(fixture.uploads).toHaveLength(1);
});

// 重复关闭不能延长写权限或把上次提交的时间戳借给仍在途的保存。
test("repeated close preserves the pending save and original deadline", async () => {
  const f = setup({ closingGraceMs: 100 });
  const session = await f.service.open(scope, first);
  const initial = await f.service.save(scope, session.id, "initial");
  await saveCallback(f, session, initial.saveId);
  await f.service.close(scope, session.id);
  f.advance(50);
  const pending = await f.service.save(scope, session.id, "late");
  await f.service.close(scope, session.id);
  expect(await f.service.status(scope, session.id)).toMatchObject({ state: "saving", saveId: pending.saveId });
  await expect(f.service.save(scope, session.id, "other")).rejects.toMatchObject({ code: "busy" });
  f.advance(51);
  await expect(f.service.save(scope, session.id, "expired")).rejects.toMatchObject({ code: "expired" });
  expect(await saveCallback(f, session, pending.saveId)).toEqual({ error: 1 });
});

// 目录操作或离开确认未完成时，已结束的文件应重新加载，失败文件的原会话必须保持。
test.each(["folder", "leave", "discard"] as const)("aborted %s restores earlier Office sessions", async (mode) => {
  const { store, client, session, fixture } = await workspace();
  await store.ensureLoaded(second, "office");
  const original = store.buffer(second)?.session;
  store.registerOfficeSave(second, async () => true);
  if (mode !== "folder") store.markOfficeDirty(second, true);
  const rejectSecond = async (id: string) => {
    if (id !== session.id) throw new EditingError("unavailable", "File unavailable");
    await fixture.service.discard(scope, id);
  };
  client.closeOffice = async (id) => {
    if (id !== session.id) throw new EditingError("unavailable", "File unavailable");
    await fixture.service.close(scope, id);
    const target = urls(session);
    await fixture.service.callback(target.callback, await signed({ key: target.key, status: 4 }));
  };
  client.discardOffice = rejectSecond;
  client.saveOffice = async () => {
    throw new EditingError("unavailable", "Write failed");
  };
  const result = mode === "folder" ? store.guardPaths(["folder"]) : store.beforeLeave();
  if (mode !== "folder") {
    await store.resolveGuard(mode === "leave" ? "save" : "discard");
    expect(store.getSnapshot().guard?.error?.code).toBe("unavailable");
    await store.resolveGuard("cancel");
  }
  expect(await result).toBe(false);
  expect(store.buffer(first)).toBeDefined();
  if (store.buffer(first)?.loading) {
    await new Promise<void>((resolve) => {
      const stop = store.subscribe(() => {
        if (store.buffer(first)?.loading) return;
        stop();
        resolve();
      });
    });
  }
  expect(store.buffer(first)?.session).toBeDefined();
  expect(store.buffer(first)?.session?.id).not.toBe(session.id);
  expect(store.buffer(second)?.session).toBe(original);
  expect(store.buffer(second)?.dirty).toBe(mode !== "folder");
});

// 旧冲突稿不能冒充终稿。终稿下载失败或提供方报告失败后都不得再覆盖旧内容。
test.each([2, 3])("failed terminal callback %d fences the previous conflict result", async (status) => {
  const { store, client, session, fixture } = await workspace();
  const { service } = fixture;
  await service.close(scope, session.id);
  fixture.change("external");
  client.saveOffice = async (id, opId) => {
    const { saveId } = await service.save(scope, id, opId);
    await saveCallback(fixture, session, saveId);
    throw new EditingError("unavailable", "Response lost");
  };
  store.markOfficeDirty(first, true);
  expect(await store.save(first)).toBe(false);
  await store.refreshOffice(first);
  expect(store.buffer(first)?.conflict).toBe(true);
  fixture.setResponse(() => new Response(null, { status: 503 }));
  expect(await saveCallback(fixture, session, "", { status })).toEqual({ error: 1 });
  fixture.setResponse(() => new Response("edited"));
  expect(await store.overwrite(first)).toBe(false);
  expect(store.buffer(first)?.dirty).toBe(true);
  expect(fixture.content()).toBe("external");
  await expect(service.save(scope, session.id, "another-save")).rejects.toMatchObject({ code: "busy" });
});

// 关闭不能延长提供方断线时已有的更短期限。
test("close cannot enable a force save beyond the original disconnect deadline", async () => {
  const f = setup();
  const session = await f.service.open(scope, first);
  const target = urls(session);
  await f.service.callback(target.callback, await signed({ key: target.key, status: 4 }));
  const deadline = (await f.service.status(scope, session.id)).expiresAt;
  f.advance(99000);
  await f.service.close(scope, session.id);
  expect((await f.service.status(scope, session.id)).expiresAt).toBe(deadline);
  f.advance(2000);
  await expect(f.service.save(scope, session.id, "late")).rejects.toMatchObject({ code: "expired" });
  expect(f.commands).toHaveLength(0);
});

// 目录操作已释放的文件又被用户明确关闭，后续文件失败也不能撤销该关闭意图。
test("aborted batch does not reopen an explicitly closed tab", async () => {
  const { store, client, session, fixture } = await workspace();
  await store.ensureLoaded(second, "office");
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  client.closeOffice = async (id) => {
    if (id === session.id) return fixture.service.discard(scope, id);
    started.resolve();
    await resume.promise;
    throw new EditingError("unavailable", "Close failed");
  };
  const batch = store.guardPaths(["folder"]);
  await started.promise;
  expect(await store.requestClose(first)).toBe(true);
  resume.resolve();
  expect(await batch).toBe(false);
  expect(store.buffer(first)).toBeUndefined();
  expect(store.buffer(second)?.session).toBeDefined();
});

// 同时保存时第二个文件先失败，不能被第一个文件随后成功的回执掩盖。
test("leave observes a faster failure in the second Office save", async () => {
  const { store, client, session, fixture } = await workspace();
  await store.ensureLoaded(second, "office");
  store.registerOfficeSave(second, async () => true);
  const resume = Promise.withResolvers<void>();
  client.saveOffice = async (id, opId) => {
    if (id !== session.id) throw new EditingError("unavailable", "Write failed");
    await resume.promise;
    const receipt = await fixture.service.save(scope, id, opId);
    await saveCallback(fixture, session, receipt.saveId);
    return receipt;
  };
  store.markOfficeDirty(first, true);
  store.markOfficeDirty(second, true);
  const a = store.save(first);
  const b = store.save(second);
  const leaving = store.beforeLeave();
  expect(await b).toBe(false);
  resume.resolve();
  expect(await a).toBe(true);
  expect(await leaving).toBe(false);
  expect(store.getSnapshot().guard).toBeNull();
  expect(store.buffer(second)).toMatchObject({ dirty: true, saveFailed: true });
});

// 确认框之外迟到的修改不在用户授权范围内，必须更新清单并等待新决定。
test("discard cannot revoke an Office draft that was not listed", async () => {
  const { store, session, fixture } = await workspace();
  await store.ensureLoaded(second, "office");
  store.markOfficeDirty(second, true);
  const leaving = store.beforeLeave();
  expect(store.getSnapshot().guard?.paths).toEqual([second]);
  store.markOfficeDirty(first, true);
  await store.resolveGuard("discard");
  expect(store.getSnapshot().guard?.paths).toEqual([first, second]);
  expect((await fixture.service.status(scope, session.id)).state).toBe("editing");
  await store.resolveGuard("cancel");
  expect(await leaving).toBe(false);
  expect(store.buffer(first)?.dirty).toBe(true);
});

// 刷新撤销期间冻结原编辑器，失败后即使超过关闭宽限期也能继续保存。
test.each([true, false])("refresh keeps the editor until revocation is confirmed (success=%s)", async (ok) => {
  const { store, session, client, fixture } = await workspace();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  client.discardOffice = async (id) => {
    started.resolve();
    await resume.promise;
    if (!ok) throw new EditingError("unavailable", "Revoke failed");
    await fixture.service.discard(scope, id);
  };
  const refreshing = store.requestReload(first);
  await started.promise;
  expect(store.buffer(first)?.session).toBe(session);
  expect(store.buffer(first)?.loading).toBe(true);
  if (!ok) store.markOfficeDirty(first, true);
  resume.resolve();
  expect(await refreshing).toBe(ok);
  expect(store.getSnapshot().guard).toBeNull();
  if (ok) {
    await store.ensureLoaded(first, "office");
    expect(store.buffer(first)?.session?.id).not.toBe(session.id);
    expect(store.buffer(first)?.dirty).toBe(false);
  } else {
    expect(store.buffer(first)).toMatchObject({ session: { id: session.id }, loading: false, closing: false });
    expect(store.buffer(first)?.error?.code).toBe("unavailable");
    fixture.advance(EDITING_DEFAULTS.closingGraceMs + 1);
    expect((await fixture.service.status(scope, session.id)).state).toBe("editing");
    client.saveOffice = async (id, opId) => {
      const receipt = await fixture.service.save(scope, id, opId);
      await saveCallback(fixture, session, receipt.saveId);
      return receipt;
    };
    expect(store.buffer(first)).toMatchObject({ dirty: true, generation: 1 });
    expect(await store.save(first)).toBe(true);
    expect(fixture.content()).toBe("edited");
  }
});

// 撤销已执行但响应丢失时，旧编辑器不能继续接受新输入。
test("refresh reconciles a lost revocation response before accepting edits", async () => {
  const { store, client, fixture, session } = await workspace();
  client.discardOffice = async (id) => {
    await fixture.service.discard(scope, id);
    throw new EditingError("unavailable", "Response lost");
  };
  expect(await store.requestReload(first)).toBe(true);
  await store.ensureLoaded(first, "office");
  expect(store.buffer(first)?.session?.id).not.toBe(session.id);
  expect(store.buffer(first)?.session?.state).toBe("editing");
});

// 断网时不能让用户在可能已撤销的会话上继续输入，恢复连接后核对原会话再解锁。
test("refresh blocks input until the original session is verified after an outage", async () => {
  const { store, client, fixture, session } = await workspace();
  const offline = async (): Promise<never> => {
    throw new EditingError("unavailable", "Offline");
  };
  client.discardOffice = offline;
  client.cancelOfficeRefresh = offline;
  expect(await store.requestReload(first)).toBe(false);
  expect(store.buffer(first)).toMatchObject({ dirty: false, pendingRefresh: 1, error: { message: "Offline" } });
  expect(await store.save(first)).toBe(false);
  client.cancelOfficeRefresh = (id, sequence) => fixture.service.cancelRefresh(scope, id, sequence);
  await store.refreshOffice(first);
  store.markOfficeDirty(first, true);
  expect(store.buffer(first)).toMatchObject({ session: { id: session.id }, dirty: true, pendingRefresh: undefined });
});

// 缓存同步期间的新编辑使原保存失效时，关闭、刷新和离开都要重新裁决最新草稿。
test.each(["close", "refresh", "leave"])("%s rechecks edits that superseded the cache sync", async (action) => {
  const { store, fixture, session } = await workspace();
  const sync = Promise.withResolvers<boolean>();
  store.registerOfficeSave(first, () => sync.promise);
  store.markOfficeDirty(first, true);
  const saving = store.save(first);
  const leaving =
    action === "leave"
      ? store.beforeLeave()
      : action === "refresh"
        ? store.requestReload(first)
        : store.requestClose(first);
  expect(store.getSnapshot().guard).toBeNull();
  store.markOfficeDirty(first, true);
  sync.resolve(true);
  expect(await saving).toBe(false);
  await Bun.sleep(0);
  expect(store.getSnapshot().guard).toMatchObject({ paths: [first], error: null });
  expect(fixture.commands).toHaveLength(0);
  await store.resolveGuard("cancel");
  expect(await leaving).toBe(false);
  expect(store.buffer(first)).toMatchObject({ session: { id: session.id }, dirty: true, generation: 2 });
  expect((await fixture.service.status(scope, session.id)).state).toBe("editing");
});

// 已恢复的编辑器必须拒绝迟到的撤销，即使该请求在网络中停留到恢复之后才到服务端。
test("refresh cancellation fences a delayed DELETE and allows a later refresh", async () => {
  const { store, client, fixture, session } = await workspace();
  const discard = client.discardOffice;
  let delayed!: () => Promise<void>;
  client.discardOffice = async (id, _signal, sequence) => {
    delayed = () => fixture.service.discard(scope, id, sequence);
    throw new EditingError("unavailable", "Timeout");
  };
  expect(await store.requestReload(first)).toBe(false);
  await expect(delayed()).rejects.toMatchObject({ code: "busy" });
  expect((await fixture.service.status(scope, session.id)).state).toBe("editing");
  client.discardOffice = discard;
  expect(await store.requestReload(first)).toBe(true);
  expect((await fixture.service.status(scope, session.id)).state).toBe("closed");
});

// 服务端已经撤销时即使传输层报忙，也不能解冻旧会话。
test("refresh checks a busy response against the actual revocation", async () => {
  const { store, client, fixture } = await workspace();
  client.discardOffice = async (id, _signal, sequence) => {
    await fixture.service.discard(scope, id, sequence);
    throw new EditingError("busy", "Busy");
  };
  expect(await store.requestReload(first)).toBe(true);
  expect(store.buffer(first)).toBeUndefined();
});

// 旧会话已经撤销后才发现迟到修改时，保留原编辑器供复制，不能静默重新加载。
test("refresh preserves a late draft even when revocation already committed", async () => {
  const { store, client, fixture } = await workspace();
  client.discardOffice = async (id, _signal, sequence) => {
    await fixture.service.discard(scope, id, sequence);
    store.markOfficeDirty(first, true);
  };
  expect(await store.requestReload(first)).toBe(false);
  expect(store.buffer(first)).toMatchObject({ dirty: true, loading: false, error: { code: "expired" } });
});

// 离开确认不能接管正在刷新的文件，否则原编辑器可能永远停留在加载状态。
test("a batch decision cannot abort an in-flight refresh", async () => {
  const { store, client, fixture, session } = await workspace();
  await store.ensureLoaded(second, "office");
  store.markOfficeDirty(second, true);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  client.discardOffice = async () => {
    started.resolve();
    await release.promise;
    throw new EditingError("unavailable", "Revoke failed");
  };
  const refreshing = store.requestReload(first);
  await started.promise;
  const leaving = store.beforeLeave();
  await store.resolveGuard("discard");
  expect(store.getSnapshot().guard?.error?.code).toBe("busy");
  await store.resolveGuard("cancel");
  expect(await leaving).toBe(false);
  release.resolve();
  expect(await refreshing).toBe(false);
  expect(store.buffer(first)).toMatchObject({ loading: false, closing: false, error: { code: "unavailable" } });
  expect(store.buffer(second)?.dirty).toBe(true);
  expect((await fixture.service.status(scope, session.id)).state).toBe("editing");
});

// 撤销持有会话租约时，取消必须等它完成才能报告终态，不能提前放行编辑。
test("refresh cancellation waits for an authorized revocation already in progress", async () => {
  const { store, client, fixture, session } = await workspace();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const authorize = fixture.files.authorize;
  fixture.files.authorize = async (owner) => {
    fixture.files.authorize = authorize;
    started.resolve();
    await release.promise;
    await authorize(owner);
  };
  let server!: Promise<void>;
  client.discardOffice = async (id, _signal, sequence) => {
    server = fixture.service.discard(scope, id, sequence);
    await started.promise;
    throw new EditingError("unavailable", "Response lost");
  };
  const refreshing = store.requestReload(first);
  await started.promise;
  await Bun.sleep(0);
  expect(store.buffer(first)?.loading).toBe(true);
  release.resolve();
  await server;
  expect(await refreshing).toBe(true);
  expect((await fixture.service.status(scope, session.id)).state).toBe("closed");
});

// 刷新和取消都必须核对会话属主，其他用户不能撤销或禁止合法刷新。
test("refresh cancellation and revocation enforce session ownership", async () => {
  const { fixture, session } = await workspace();
  const other = { ...scope, userId: "other" };
  await expect(fixture.service.cancelRefresh(other, session.id, 1)).rejects.toMatchObject({ code: "not-found" });
  await expect(fixture.service.discard(other, session.id, 1)).rejects.toMatchObject({ code: "not-found" });
  await fixture.service.discard(scope, session.id, 1);
  expect((await fixture.service.status(scope, session.id)).state).toBe("closed");
});

// 撤销与取消均断网后，恢复连接发现会话终止时要解除冻结供复制，不允许再保存。
test.each([
  "expired",
  "not-found",
] as const)("a %s refresh recovery releases the retained draft for copying", async (code) => {
  const { store, client, fixture, session } = await workspace();
  const cancel = client.cancelOfficeRefresh;
  const offline = async (): Promise<never> => {
    throw new EditingError("unavailable", "Offline");
  };
  client.discardOffice = async () => {
    store.markOfficeDirty(first, true);
    await offline();
  };
  client.cancelOfficeRefresh = offline;
  expect(await store.requestReload(first)).toBe(false);
  expect(store.buffer(first)).toMatchObject({ pendingRefresh: 1, dirty: true });
  const target = urls(session);
  await fixture.service.callback(target.callback, await signed({ key: target.key, status: 4 }));
  fixture.advance(EDITING_DEFAULTS.closingGraceMs + 1);
  client.cancelOfficeRefresh =
    code === "expired"
      ? cancel
      : async () => {
          throw new EditingError("not-found", "Session unavailable");
        };
  await store.refreshOffice(first);
  expect(store.buffer(first)).toMatchObject({
    session: { id: session.id, state: "expired" },
    pendingRefresh: undefined,
    loading: false,
    closing: false,
    dirty: true,
    generation: 1,
    error: { code },
  });
  expect(store.buffer(first)?.session?.initialization).toBe(session.initialization);
  expect(await store.save(first)).toBe(false);
  expect(fixture.commands).toHaveLength(0);
  const refreshing = store.requestReload(first);
  await store.resolveGuard("cancel");
  expect(await refreshing).toBe(false);
  expect(store.buffer(first)?.dirty).toBe(true);
});
