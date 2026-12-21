import { expect, spyOn, test } from "bun:test";
import { EDITING_DEFAULTS, EditingError } from "../../contracts";
import { saveCallback, scope } from "./editing-service-fixture";
import { first, second, workspace } from "./office-workspace-fixture";

// 原上传结果不明时新草稿不能借用旧回执，确认原字节后才能用新操作写回。
test.each([false, true])("a newer draft reconciles the original upload (lost response: %s)", async (lost) => {
  const { store, client, session, fixture } = await workspace();
  const { service, files } = fixture;
  const ids: string[] = [];
  const upload = files.upload;
  files.upload = async () => {
    throw new EditingError("unavailable", "Receipt lost");
  };
  client.saveOffice = async (id, opId, _signal, confirmSaveId) => {
    ids.push(opId);
    const before = fixture.commands.length;
    const receipt = await service.save(scope, id, opId, confirmSaveId);
    if (before !== fixture.commands.length) await saveCallback(fixture, session, receipt.saveId);
    if (lost && ids.length === 1) throw new EditingError("unavailable", "Response lost");
    return receipt;
  };
  store.markOfficeDirty(first, true);
  expect(await store.save(first)).toBe(false);
  expect((await service.status(scope, session.id)).unconfirmedSaveOpId).toBe(ids[0]);
  files.upload = upload;
  fixture.setOutput("new draft");
  store.markOfficeDirty(first, true);
  expect(await store.save(first)).toBe(false);
  expect(ids).toEqual([ids[0], ids[0]]);
  expect(fixture.commands).toHaveLength(1);
  expect(store.buffer(first)?.dirty).toBe(true);
  fixture.change("edited");
  expect(await store.save(first)).toBe(true);
  expect(ids).toHaveLength(4);
  expect(ids[2]).toBe(ids[0]);
  expect(ids[3]).not.toBe(ids[0]);
  expect(fixture.commands).toHaveLength(2);
  expect(fixture.uploads).toHaveLength(1);
  expect(fixture.content()).toBe("new draft");
  expect(store.buffer(first)?.dirty).toBe(false);
});

// 确认期间新增的干净文档需要结束会话，新增草稿必须单独裁决。
test.each([false, true])("leave revisits Office tabs opened during a decision (dirty: %s)", async (dirty) => {
  const { store, client, session, fixture } = await workspace();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  client.saveOffice = async (id, opId, _signal, confirmSaveId) => {
    started.resolve();
    await resume.promise;
    const receipt = await fixture.service.save(scope, id, opId, confirmSaveId);
    await saveCallback(fixture, session, receipt.saveId);
    return receipt;
  };
  store.markOfficeDirty(first, true);
  const leaving = store.beforeLeave();
  const saving = store.resolveGuard("save");
  await started.promise;
  await store.ensureLoaded(second, "office");
  const other = store.buffer(second)!.session!;
  if (dirty) store.markOfficeDirty(second, true);
  resume.resolve();
  await saving;
  if (dirty) {
    await Bun.sleep(0);
    expect(store.getSnapshot().guard?.paths).toEqual([second]);
    expect((await fixture.service.status(scope, other.id)).state).toBe("editing");
    await store.resolveGuard("discard");
  }
  expect(await leaving).toBe(true);
  expect((await fixture.service.status(scope, other.id)).state).toBe(dirty ? "closed" : "closing");
  expect(fixture.commands).toHaveLength(1);
});

// 另一文件关闭期间已结束的失败必须阻止离开，下一次离开不能重复消费旧失败。
test.each(["save", "overwrite"] as const)("leave retains a fast %s failure until clean close completes", async (op) => {
  const { store, client, fixture } = await workspace();
  await store.ensureLoaded(second, "office");
  store.registerOfficeSave(second, async () => true);
  const closing = Promise.withResolvers<void>();
  const close = client.closeOffice;
  client.closeOffice = async (id) => {
    await closing.promise;
    return close(id);
  };
  const unavailable = async (): Promise<never> => {
    throw new EditingError("unavailable", "Write failed");
  };
  client.saveOffice = unavailable;
  client.overwriteOffice = unavailable;
  const leave = store.beforeLeave();
  store.markOfficeDirty(second, true);
  expect(await store[op](second)).toBe(false);
  const open = client.openOffice;
  const time = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(time);
  let attempts = 0;
  client.openOffice = async (...args) => {
    if (++attempts === 1) {
      clock.mockReturnValue(time + EDITING_DEFAULTS.closingGraceMs - 10);
      fixture.advance(EDITING_DEFAULTS.closingGraceMs + 1);
      throw new EditingError("busy", "Still closing");
    }
    return open(...args);
  };
  try {
    closing.resolve();
    await Bun.sleep(0);
    expect(store.getSnapshot().guard).toBeNull();
    expect(await leave).toBe(false);
    expect(store.buffer(first)?.loading).toBe(true);
    await new Promise<void>((resolve) => {
      const stop = store.subscribe(() => {
        if (store.buffer(first)?.loading) return;
        stop();
        resolve();
      });
    });
    expect(store.buffer(first)?.session?.state).toBe("editing");
    expect(store.buffer(second)?.dirty).toBe(true);
    const next = store.beforeLeave();
    expect(store.getSnapshot().guard?.paths).toEqual([second]);
    await store.resolveGuard("cancel");
    expect(await next).toBe(false);
  } finally {
    clock.mockRestore();
  }
});

// 恢复请求等待旧占用释放时，关闭标签或切换环境必须取消重开。
test.each(["close", "switch"])("cancel pending Office recovery on %s", async (action) => {
  const { store, client, session } = await workspace();
  await store.ensureLoaded(second, "office");
  const close = client.closeOffice;
  client.closeOffice = async (id) => {
    if (id === session.id) return close(id);
    throw new EditingError("unavailable", "Close failed");
  };
  let recovery: AbortSignal | undefined;
  client.openOffice = async (_file, signal) => {
    recovery = signal;
    throw new EditingError("busy", "Still closing");
  };
  expect(await store.beforeLeave()).toBe(false);
  expect(recovery?.aborted).toBe(false);
  if (action === "close") expect(await store.requestClose(first)).toBe(true);
  else store.connect("other");
  expect(recovery?.aborted).toBe(true);
  expect(store.buffer(first)).toBeUndefined();
});

// 撤销和取消均失败后再次刷新，只有原会话恢复可写才允许保存。
test.each(["editing", "closed", "offline"])("toolbar refresh reconciles a frozen draft (%s)", async (state) => {
  const { store, client, fixture, session } = await workspace();
  const cancel = client.cancelOfficeRefresh;
  client.discardOffice = async () => {
    store.markOfficeDirty(first, true);
    throw new EditingError("unavailable", "Lost refresh");
  };
  const sequences: number[] = [];
  client.cancelOfficeRefresh = async (id, sequence) => {
    sequences.push(sequence);
    if (sequences.length === 1 || state === "offline") throw new EditingError("unavailable", "Offline");
    return cancel(id, sequence);
  };
  expect(await store.requestReload(first)).toBe(false);
  if (state === "closed") await fixture.service.discard(scope, session.id);
  const retry = store.requestReload(first);
  await Bun.sleep(0);
  expect(sequences).toEqual([1, 1]);
  if (state === "offline") {
    expect(store.getSnapshot().guard).toBeNull();
    expect(store.buffer(first)).toMatchObject({ pendingRefresh: 1, error: { message: "Offline" } });
  } else {
    expect(store.getSnapshot().guard?.paths).toEqual([first]);
    expect(store.buffer(first)).toMatchObject({ pendingRefresh: undefined, session: { state } });
    if (state === "editing") {
      client.saveOffice = async (id, opId, _signal, confirmSaveId) => {
        const receipt = await fixture.service.save(scope, id, opId, confirmSaveId);
        await saveCallback(fixture, session, receipt.saveId);
        return receipt;
      };
      client.discardOffice = (id, _signal, sequence) => fixture.service.discard(scope, id, sequence);
      await store.resolveGuard("save");
      expect(await retry).toBe(true);
      expect(fixture.content()).toBe("edited");
      return;
    }
    await store.resolveGuard("cancel");
  }
  expect(await retry).toBe(false);
  expect(store.buffer(first)?.dirty).toBe(true);
  expect(await store.save(first)).toBe(false);
});

// 超时的旧回调在新命令提交前取得上传占用时，仍需保留两次操作的身份。
test("a late upload after the status check can still be reconciled on retry", async () => {
  const { store, client, session, fixture } = await workspace();
  const { files, service } = fixture;
  const operations: string[] = [];
  let original = "";
  client.saveOffice = async (id, opId, _signal, confirmSaveId) => {
    operations.push(opId);
    const receipt = await service.save(scope, id, opId, confirmSaveId);
    if (!original) {
      original = receipt.saveId;
      fixture.advance(EDITING_DEFAULTS.timeoutMs + 1);
    } else if (receipt.saveId !== original) await saveCallback(fixture, session, receipt.saveId);
    return receipt;
  };
  store.markOfficeDirty(first, true);
  expect(await store.save(first)).toBe(false);
  store.markOfficeDirty(first, true);
  store.registerOfficeSave(first, async () => {
    const upload = files.upload;
    files.upload = async () => {
      throw new EditingError("unavailable", "Receipt lost");
    };
    await saveCallback(fixture, session, original);
    files.upload = upload;
    return true;
  });
  expect(await store.save(first)).toBe(false);
  expect(store.buffer(first)?.dirty).toBe(true);
  fixture.change("edited");
  fixture.setOutput("new draft");
  store.registerOfficeSave(first, async () => true);
  expect(await store.save(first)).toBe(true);
  const [a, b] = operations;
  expect(a).not.toBe(b);
  expect(operations).toEqual([a, b, a, b]);
  expect(fixture.content()).toBe("new draft");
});

// 核对旧操作期间放弃失败，原操作仍须可恢复，失效的查询不能覆盖重试。
test("an interrupted recovery keeps the original upload for retry", async () => {
  const { store, client, session, fixture } = await workspace();
  const { files, service } = fixture;
  const upload = files.upload;
  files.upload = async () => {
    throw new EditingError("unavailable", "Upload unconfirmed");
  };
  client.saveOffice = async (id, opId, _signal, confirmSaveId) => {
    const count = fixture.commands.length;
    const receipt = await service.save(scope, id, opId, confirmSaveId);
    if (count !== fixture.commands.length) await saveCallback(fixture, session, receipt.saveId);
    return receipt;
  };
  store.markOfficeDirty(first, true);
  expect(await store.save(first)).toBe(false);
  store.markOfficeDirty(first, true);
  const status = client.getSession;
  const release = Promise.withResolvers<void>();
  client.getSession = async (id) => {
    await release.promise;
    return status(id);
  };
  client.discardOffice = async () => {
    throw new EditingError("busy", "Still writing");
  };
  const interrupted = store.save(first);
  const leaving = store.guardPaths([first]);
  await store.resolveGuard("discard");
  await store.resolveGuard("cancel");
  expect(await leaving).toBe(false);
  client.getSession = status;
  files.upload = upload;
  fixture.change("edited");
  fixture.setOutput("new draft");
  expect(await store.save(first)).toBe(true);
  release.resolve();
  expect(await interrupted).toBe(false);
  expect(fixture.content()).toBe("new draft");
  expect(store.buffer(first)?.dirty).toBe(false);
});

// 确认框打开之后启动的独立保存和覆盖失败，必须中止离开且保留草稿。
test.each([
  ["save", "save"],
  ["save", "discard"],
  ["overwrite", "save"],
  ["overwrite", "discard"],
] as const)("late %s failure blocks dialog %s", async (op, choice) => {
  const { store, client, session, fixture } = await workspace();
  const release = Promise.withResolvers<void>();
  const write = async (): Promise<never> => {
    await release.promise;
    throw new EditingError("unavailable", "Write failed");
  };
  client.saveOffice = write;
  client.overwriteOffice = write;
  store.markOfficeDirty(first, true);
  const leaving = store.beforeLeave();
  const saving = store[op](first);
  const deciding = store.resolveGuard(choice);
  await Bun.sleep(0);
  expect(store.getSnapshot().guard?.busy).toBe(true);
  release.resolve();
  expect(await saving).toBe(false);
  await deciding;
  expect(store.getSnapshot().guard).toBeNull();
  expect(await leaving).toBe(false);
  expect(store.buffer(first)?.dirty).toBe(true);
  expect((await fixture.service.status(scope, session.id)).state).toBe("editing");
});

// 恢复中的干净文件没有待保存内容，不能阻碍用户保存其他文档后离开。
test.each(["loading", "frozen"])("a clean %s tab does not block another draft", async (state) => {
  const { store, client, fixture, session } = await workspace();
  await store.ensureLoaded(second, "office");
  if (state === "loading") {
    const close = client.closeOffice;
    client.closeOffice = async (id) => {
      if (id !== session.id) throw new EditingError("unavailable", "Close failed");
      await close(id);
    };
    expect(await store.beforeLeave()).toBe(false);
    expect(store.buffer(first)?.loading).toBe(true);
    client.closeOffice = close;
  } else {
    const offline = async (): Promise<never> => {
      throw new EditingError("unavailable", "Offline");
    };
    client.discardOffice = offline;
    client.cancelOfficeRefresh = offline;
    expect(await store.requestReload(first)).toBe(false);
    expect(store.buffer(first)?.pendingRefresh).toBe(1);
  }
  const other = store.buffer(second)!.session!;
  client.saveOffice = async (id, opId, _signal, confirmSaveId) => {
    const receipt = await fixture.service.save(scope, id, opId, confirmSaveId);
    await saveCallback(fixture, other, receipt.saveId);
    return receipt;
  };
  store.registerOfficeSave(second, async () => true);
  store.markOfficeDirty(second, true);
  const leave = store.beforeLeave();
  expect(store.getSnapshot().guard?.paths).toEqual([second]);
  await store.resolveGuard("save");
  expect(store.getSnapshot().guard).toBeNull();
  expect(await leave).toBe(true);
  expect(fixture.content()).toBe("edited");
  expect(store.buffer(first)).toBeUndefined();
});

// 旧命令本身在新操作预检后才登记，后续重试仍能通过会话中待核对的操作恢复。
test("a delayed original POST can claim the file after the next draft's status check", async () => {
  const { store, client, session, fixture } = await workspace();
  const { service, files } = fixture;
  const operations: string[] = [];
  let delayed!: () => Promise<void>;
  client.saveOffice = async (id, opId, _signal, confirmSaveId) => {
    operations.push(opId);
    if (operations.length === 1) {
      delayed = async () => {
        const receipt = await service.save(scope, id, opId);
        const upload = files.upload;
        files.upload = async () => {
          throw new EditingError("unavailable", "Unknown upload");
        };
        await saveCallback(fixture, session, receipt.saveId);
        files.upload = upload;
      };
      throw new EditingError("unavailable", "Response lost");
    }
    const receipt = await service.save(scope, id, opId, confirmSaveId);
    if (!confirmSaveId) await saveCallback(fixture, session, receipt.saveId);
    return receipt;
  };
  store.markOfficeDirty(first, true);
  expect(await store.save(first)).toBe(false);
  store.markOfficeDirty(first, true);
  store.registerOfficeSave(first, async () => {
    await delayed();
    return true;
  });
  expect(await store.save(first)).toBe(false);
  fixture.change("edited");
  fixture.setOutput("new draft");
  store.registerOfficeSave(first, async () => true);
  expect(await store.save(first)).toBe(true);
  const [a, b] = operations;
  expect(a).not.toBe(b);
  expect(operations).toEqual([a, b, a, b]);
  expect(fixture.content()).toBe("new draft");
});
