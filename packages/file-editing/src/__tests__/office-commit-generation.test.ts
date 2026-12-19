import { expect, test } from "bun:test";
import { EditingError } from "../../contracts";
import { saveCallback, scope, setup } from "./editing-service-fixture";

// 未确认的旧上传不能被新保存恰好匹配当前磁盘的内容误认为已经结束。
test("an unknown upload blocks a different save generation until its own result is confirmed", async () => {
  const f = setup({ timeoutMs: 20 });
  const session = await f.service.open(scope, "a.docx");
  const first = await f.service.save(scope, session.id, "save-a");
  const original = f.files.upload;
  let complete!: () => void;
  let entered = () => {};
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  f.files.upload = (...args) =>
    new Promise((resolve, reject) => {
      complete = () => void original(...args).then(resolve, reject);
      entered();
    });
  const uploadA = saveCallback(f, session, first.saveId);
  await started;
  expect(await uploadA).toEqual({ error: 1 });
  f.setOutput("original");
  await expect(f.service.save(scope, session.id, "save-b")).rejects.toMatchObject({ code: "unavailable" });
  expect((await f.service.status(scope, session.id)).lastSavedAt).toBeNull();
  complete();
  await Bun.sleep(0);
  f.files.upload = original;
  f.setOutput("edited");
  expect(await saveCallback(f, session, first.saveId)).toEqual({ error: 0 });
  f.setOutput("original");
  const second = await f.service.save(scope, session.id, "save-b");
  expect(await saveCallback(f, session, second.saveId)).toEqual({ error: 0 });
  expect(f.content()).toBe("original");
});

// 相同保存编号也不能用另一份内容清除旧上传的占用。
test("a retried save cannot reconcile an earlier upload using different bytes", async () => {
  const f = setup();
  const session = await f.service.open(scope, "a.docx");
  const save = await f.service.save(scope, session.id, "same-save");
  const original = f.files.upload;
  let fail = true;
  f.files.upload = async (...args) => {
    if (fail) throw new EditingError("unavailable", "Unknown remote outcome");
    return original(...args);
  };
  expect(await saveCallback(f, session, save.saveId)).toEqual({ error: 1 });
  f.setOutput("original");
  expect(await saveCallback(f, session, save.saveId)).toEqual({ error: 1 });
  expect((await f.service.status(scope, session.id)).lastSavedAt).toBeNull();
  fail = false;
  f.change("edited");
  f.setOutput("edited");
  expect(await saveCallback(f, session, save.saveId)).toEqual({ error: 0 });
});

// 当请求回执丢失且旧写回尚未完成，其他操作不得拿到旧保存编号并误确认新编辑。
test("an unrelated operation cannot borrow a pending save receipt", async () => {
  const f = setup();
  const session = await f.service.open(scope, "a.docx");
  const first = await f.service.save(scope, session.id, "a");
  await expect(f.service.save(scope, session.id, "b")).rejects.toMatchObject({ code: "busy" });
  expect(await f.service.save(scope, session.id, "a")).toEqual(first);
  expect(f.commands).toHaveLength(1);
  await saveCallback(f, session, first.saveId);
  const second = await f.service.save(scope, session.id, "b");
  expect(second.saveId).not.toBe(first.saveId);
  expect(f.commands).toHaveLength(2);
});

// 旧上传已由提供方先确认，即使原命令去重期限已过，核对也不能保存未经授权的新缓存。
test("confirming a completed upload after command expiry never starts another force-save", async () => {
  const f = setup({ receiptTtlMs: 100 });
  const session = await f.service.open(scope, "a.docx");
  const { saveId } = await f.service.save(scope, session.id, "original");
  const upload = f.files.upload;
  f.files.upload = async () => {
    throw new EditingError("unavailable", "Lost receipt");
  };
  f.advance(101);
  expect(await saveCallback(f, session, saveId)).toEqual({ error: 1 });
  expect((await f.service.status(scope, session.id)).unconfirmedSaveOpId).toBe("original");
  f.files.upload = upload;
  f.change("edited");
  expect(await saveCallback(f, session, saveId)).toEqual({ error: 0 });
  f.setOutput("unrequested");
  expect(await f.service.save(scope, session.id, "original", saveId)).toEqual({ saveId });
  await expect(f.service.save(scope, session.id, "different", saveId)).rejects.toMatchObject({ code: "unavailable" });
  await expect(f.service.save(scope, session.id, "original", "unknown")).rejects.toMatchObject({ code: "unavailable" });
  expect(f.commands).toHaveLength(1);
  expect(f.content()).toBe("edited");
});

// 读回文件错误不得伪造会话终止或可覆盖的冲突，原占用须保留以供重试。
test.each(["not-found", "conflict"] as const)("readback failure %s preserves the upload claim", async (code) => {
  const f = setup();
  const session = await f.service.open(scope, "a.docx");
  const { saveId } = await f.service.save(scope, session.id, "original");
  f.files.upload = async () => {
    throw new EditingError("unavailable", "Lost receipt");
  };
  expect(await saveCallback(f, session, saveId)).toEqual({ error: 1 });
  const read = f.files.readSnapshot;
  f.files.readSnapshot = async () => {
    throw new EditingError(code, "File unavailable");
  };
  await expect(f.service.save(scope, session.id, "original", saveId)).rejects.toMatchObject({ code: "unavailable" });
  expect(await f.service.status(scope, session.id)).toMatchObject({
    state: "save-failed",
    conflict: false,
    unconfirmedSaveOpId: "original",
  });
  f.files.readSnapshot = read;
  f.change("edited");
  expect(await f.service.save(scope, session.id, "original", saveId)).toEqual({ saveId });
  expect(f.commands).toHaveLength(1);
});
