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

  /** Only restore files ended by this action and still wanted by the host. */
  async run(paths: readonly string[] | null, action: GuardAction): Promise<boolean> {
    const scope: Scope = { paths, action, ended: new Set() };
    this.scopes.add(scope);
    try {
      const allowed = await this.check(scope);
      if (!this.scopes.has(scope)) return false;
      if (allowed && !this.affected(scope).some(dirty)) {
        // An explicit tab close supersedes a pending batch's recovery of the same file.
        for (const other of this.scopes)
          for (const path of other.ended) if (includes(scope, path)) other.ended.delete(path);
        return true;
      }
      for (const path of scope.ended) if (!this.store.buffer(path)) void this.store.ensureLoaded(path, "office");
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
    while (this.scopes.has(scope) && !this.decision) {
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
    try {
      // A batch must not abort another guard's revocation or take over its loading state.
      if (decision.targets.some(({ path }) => this.closures.has(path) || this.store.buffer(path)?.closing))
        throw new EditingError("busy", "unsavedChanges");
      for (const target of decision.targets) {
        const { path } = target;
        const buffer = this.store.buffer(path);
        if (!buffer) continue;
        if (
          buffer.session?.id !== target.session?.id ||
          (dirty(buffer) && (!dirty(target) || buffer.generation !== target.generation))
        )
          throw new EditingError("busy", "unsavedChanges");
        if (choice === "save") {
          const saved = await this.store.save(path);
          if (this.decision !== decision) return;
          if (!saved) throw this.store.buffer(path)?.error ?? new EditingError("conflict", "unsavedChanges");
        }
        if (choice === "save" && this.store.buffer(path)?.dirty) throw new EditingError("busy", "unsavedChanges");
        if (buffer.session) {
          const discard = choice === "discard" && dirty(target);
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
      const affected = this.affected(scope);
      decision.targets = affected.filter((b) => dirty(b) || b.kind === "office");
      this.publish({ paths: affected.filter(dirty).map((b) => b.path), busy: false, error: editingError(error) });
    }
  }
}
