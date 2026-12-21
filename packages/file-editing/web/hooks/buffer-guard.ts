import { EditingError } from "../../contracts";
import { editingError } from "./editing-errors";
import type { EditingStore } from "./editing-store";
import { closeOfficeBuffer, finishOfficeGuard, type SaveResult } from "./office-operations";
import type { EditingBuffer, EditingGuard } from "./types";

type GuardAction = "keep" | "close" | "refresh";
interface Scope {
  paths: readonly string[] | null;
  action: GuardAction;
  ended: Set<string>;
  failed?: boolean;
  decisionWrite?: Promise<SaveResult>;
}
interface Decision {
  scope: Scope;
  targets: EditingBuffer[];
  done(allowed: boolean): void;
}
const dirty = (buffer: EditingBuffer) => buffer.dirty || buffer.saving;
const includes = (scope: Scope, path: string) =>
  !scope.paths || scope.paths.some((root) => path === root || path.startsWith(`${root}/`));

/** One dialog per environment, with independent cleanup for overlapping tab and workspace actions. */
export class BufferGuard {
  private readonly closures = new Map<string, Promise<boolean>>();
  private readonly scopes = new Set<Scope>();
  private decision: Decision | null = null;
  constructor(
    private readonly store: EditingStore,
    private readonly operation: (path: string) => Promise<SaveResult> | undefined,
    private readonly remove: (path: string) => void,
    private readonly publish: (guard: EditingGuard | null) => void,
  ) {}

  /** Old completions must never affect another environment, even when paths match. */
  suspend() {
    this.closures.clear();
    this.scopes.clear();
    this.decision?.done(false);
    this.decision = null;
  }

  /** A fast write can settle and disappear while a different tab is still closing. */
  trackWrite(path: string, result: Promise<SaveResult>) {
    const watching = [...this.scopes].filter((scope) => scope.action !== "keep" && includes(scope, path));
    void result.then((outcome) => {
      if (outcome !== false) return;
      for (const scope of watching) {
        // The dialog reports its own save errors and lets the user retry them.
        if (scope.decisionWrite === result || !this.scopes.has(scope)) continue;
        scope.failed = true;
        const decision = this.decision;
        if (decision?.scope === scope && !this.store.getSnapshot().guard?.busy) {
          this.decision = null;
          this.publish(null);
          decision.done(false);
        }
      }
    });
  }

  /** Only restore files ended by this action and still wanted by the host. */
  async run(paths: readonly string[] | null, action: GuardAction): Promise<boolean> {
    const scope: Scope = { paths, action, ended: new Set() };
    this.scopes.add(scope);
    try {
      while (await this.check(scope)) {
        if (!this.scopes.has(scope)) return false;
        if (scope.failed) break;
        // A dialog only covers its original targets. New drafts need their own decision.
        if (this.affected(scope).some((b) => dirty(b) || b.kind === "office")) continue;
        // An explicit tab close supersedes a pending batch's recovery of the same file.
        for (const other of this.scopes)
          for (const path of other.ended) if (includes(scope, path)) other.ended.delete(path);
        return true;
      }
      if (!this.scopes.has(scope)) return false;
      for (const path of scope.ended) if (!this.store.buffer(path)) void this.store.ensureLoaded(path, "office", true);
      return false;
    } finally {
      this.scopes.delete(scope);
    }
  }

  private affected(scope: Scope) {
    return Object.values(this.store.getSnapshot().buffers).filter((buffer) => includes(scope, buffer.path));
  }

  private async check(scope: Scope): Promise<boolean> {
    const { action } = scope;
    while (this.scopes.has(scope) && !scope.failed && !this.decision) {
      const affected = this.affected(scope);
      // Capture all promises together. A faster failure disappears from the store while another file is saving.
      if (action !== "keep") {
        const writes = affected.filter((b) => b.kind === "office" && this.operation(b.path));
        if (writes.length) {
          const pending = writes.map((b) => this.operation(b.path));
          // Superseded saves leave the newer draft for the next decision. A failed write stops the entire action.
          const results = pending.length === 1 ? [await pending[0]] : await Promise.all(pending);
          if (results.includes(false) || writes.some((b) => this.store.buffer(b.path)?.session?.id !== b.session?.id))
            return false;
          continue;
        }
      }
      const unresolved = affected.find((b) => dirty(b) && b.pendingRefresh !== undefined);
      if (unresolved) {
        await this.store.refreshOffice(unresolved.path);
        const current = this.store.buffer(unresolved.path);
        if (current?.session?.id !== unresolved.session?.id || current?.pendingRefresh !== undefined) return false;
        continue;
      }
      if (affected.some(dirty)) {
        return new Promise<boolean>((done) => {
          this.decision = { scope, done, targets: affected.filter((b) => dirty(b) || b.kind === "office") };
          this.publish({ paths: affected.filter(dirty).map((b) => b.path), error: null, busy: false });
        });
      }
      const next = affected.find((b) => b.session);
      if (!next?.session) {
        if (affected.some((b) => b.closing)) return false;
        for (const buffer of affected) if (action !== "keep" || buffer.kind === "office") this.remove(buffer.path);
        return true;
      }
      if (!(await closeOfficeBuffer(this.store, next.path, action === "refresh", this.closures))) return false;
      if (!this.scopes.has(scope)) return false;
      const current = this.store.buffer(next.path);
      if (current?.session && current.session.id !== next.session.id) return false;
      if (current && !dirty(current)) {
        scope.ended.add(next.path);
        this.remove(next.path);
      }
    }
    return false;
  }

  /** A decision applies only to the file generations presented to the user. */
  async resolve(choice: "save" | "discard" | "cancel") {
    const guard = this.store.getSnapshot().guard;
    const decision = this.decision;
    if (!decision || !guard || guard.busy) return;
    const { scope } = decision;
    const finish = (allowed: boolean) => {
      this.decision = null;
      this.publish(null);
      decision.done(allowed);
    };
    if (choice === "cancel") return finish(false);
    this.publish({ ...guard, busy: true, error: null });
    let activePath: string | undefined;
    try {
      // A batch must not abort another guard's revocation or take over its loading state.
      if (decision.targets.some(({ path }) => this.closures.has(path) || this.store.buffer(path)?.closing))
        throw new EditingError("busy", "unsavedChanges");
      for (const target of decision.targets) {
        if (scope.failed) return finish(false);
        const { path } = target;
        activePath = path;
        // A toolbar save may have started after the dialog opened, even when the user chose discard.
        if (scope.action !== "keep" && target.kind === "office") {
          let writing = this.operation(path);
          while (writing) {
            const result = await writing;
            if (this.decision !== decision) return;
            if (scope.failed || result === false) return finish(false);
            writing = this.operation(path);
          }
        }
        const buffer = this.store.buffer(path);
        if (!buffer) continue;
        if (
          buffer.session?.id !== target.session?.id ||
          (dirty(buffer) && (!dirty(target) || buffer.generation !== target.generation))
        )
          throw new EditingError("busy", "unsavedChanges");
        if (choice === "save" && dirty(buffer)) {
          const saving = this.store.save(path);
          scope.decisionWrite = this.operation(path);
          const saved = await saving;
          scope.decisionWrite = undefined;
          if (this.decision !== decision) return;
          if (scope.failed) return finish(false);
          if (!saved) throw this.store.buffer(path)?.error ?? new EditingError("conflict", "unsavedChanges");
        }
        if (choice === "save" && this.store.buffer(path)?.dirty) throw new EditingError("busy", "unsavedChanges");
        if (buffer.session) {
          const discard = choice === "discard" && dirty(buffer);
          const action = discard ? "discard" : scope.action === "refresh" ? "refresh" : "close";
          const finished = await finishOfficeGuard(this.store, path, action);
          if (this.decision !== decision) return;
          if (!finished) return finish(false);
          const current = this.store.buffer(path);
          if (current?.generation !== buffer.generation || (!discard && current.dirty))
            throw new EditingError("busy", "unsavedChanges");
          scope.ended.add(path);
        }
        if (scope.action !== "keep" || buffer.kind === "office") this.remove(path);
        else if (choice === "discard") {
          await this.store.reload(path);
          if (this.decision !== decision) return;
          if (this.store.buffer(path)?.dirty)
            throw this.store.buffer(path)?.error ?? new EditingError("unavailable", "unsavedChanges");
        }
      }
      finish(true);
    } catch (error) {
      if (this.decision !== decision) return;
      if (scope.failed) return finish(false);
      const affected = this.affected(scope);
      const paths = affected.filter(dirty).map((b) => b.path);
      if (!paths.length) {
        if (activePath) this.store.patch(activePath, { error: editingError(error) });
        return finish(false);
      }
      decision.targets = affected.filter((b) => dirty(b) || b.kind === "office");
      this.publish({ paths, busy: false, error: editingError(error) });
    }
  }
}
