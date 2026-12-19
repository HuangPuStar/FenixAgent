import { afterEach, expect, test } from "bun:test";
import { type EditingClient, EditingError } from "../../contracts";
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
    discardOffice: (id) => service.discard(scope, id),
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
  expect((await fixture.service.status(scope, session.id)).state).toBe("closing");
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

// 只有干净的编辑器退出后才发出刷新撤销命令。撤销失败时保留原会话供重试。
test.each([true, false])("refresh retires the old editor before revocation (success=%s)", async (ok) => {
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
  expect(store.buffer(first)?.session).toBeUndefined();
  expect(store.buffer(first)?.loading).toBe(true);
  store.markOfficeDirty(first, true);
  expect(store.buffer(first)?.dirty).toBe(false);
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
  }
});
