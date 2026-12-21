import { afterEach } from "bun:test";
import { type EditingClient } from "../../contracts";
import { EditingStore } from "../../web/hooks/editing-store";
import { scope, setup } from "./editing-service-fixture";

export const first = "folder/a.docx";
export const second = "folder/b.docx";
const stores: EditingStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.suspend();
});

/** Exercises the browser guard and the real editing service against the same workspace. */
export async function workspace() {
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
    saveOffice: (id, opId, _signal, confirmSaveId) => service.save(scope, id, opId, confirmSaveId),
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
