import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act } from "react";
import type { ChatTimelineRenderer } from "../chat/shell/chat-interface-types";
import type { ThreadEntry } from "../chat/types";
import {
  context,
  entries,
  fileEntry,
  mountTimeline,
  renderer,
  show,
  state,
  textarea,
  unmountTimeline,
} from "./helpers/chat-timeline-fixture";

beforeEach(mountTimeline);
afterEach(unmountTimeline);

function writeFile(path: string): ThreadEntry {
  return {
    type: "tool_call",
    toolCall: { id: path, turnId: "t", status: "complete", title: "write", rawInput: { file_path: path } },
  };
}

// 旧授权在新增候选和更换预览端口时不重探；打开仍必须通过当前授权和最新端口。
test("keeps A while B is pending and dispatches an authorized preview to the current port", async () => {
  let finishOpen: ((allowed: boolean) => void) | undefined;
  let finishB: ((allowed: boolean) => void) | undefined;
  const original = mock((_id: string, _path: string) => {});
  const replacement = mock((_id: string, _path: string) => {});
  let aProbes = 0;
  const authorize = mock(async (_id: string, path: string) => {
    if (path.endsWith("new.txt"))
      return new Promise<boolean>((resolve) => {
        finishB = resolve;
      });
    if (++aProbes === 1) return true;
    return new Promise<boolean>((resolve) => {
      finishOpen = resolve;
    });
  });
  const props = { renderTimeline: renderer, authorizeTimelineFile: authorize, onOpenWorkspaceFile: original };
  await act(async () => show(props));
  const old = context;
  const first = old.turns[0]!.changedFiles[0]!;
  act(() => old.actions.openWorkspaceFile?.(first.fileId));
  const projectEntries = () => [...entries, writeFile("user/new.txt")];
  await act(async () => show({ ...props, projectEntries, onOpenWorkspaceFile: replacement }));
  expect(context.turns[0]?.changedFiles).toEqual([first]);
  expect(aProbes).toBe(2);
  await act(async () => finishOpen!(true));
  expect(original).not.toHaveBeenCalled();
  expect(replacement.mock.calls).toEqual([["env_timeline", "user/note.txt"]]);
  await act(async () => finishB!(true));
  expect(context.turns[0]?.changedFiles.map(({ label }) => label)).toEqual(["new.txt", "note.txt"]);
});

// 受控时钟模拟一个不接收取消的宿主；首个有效证明独立发布，迟到 true 不能恢复超时授权。
test("publishes independent grants with four in flight and never grants a timed-out candidate", async () => {
  const timers: Array<() => void> = [];
  const realTimeout = globalThis.setTimeout;
  const timeout = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number) => {
    if (delay === 5_000) {
      timers.push(callback);
      return 0;
    }
    return realTimeout(callback, delay);
  }) as typeof setTimeout);
  const pending = new Map<string, { resolve: (allowed: boolean) => void; signal: AbortSignal }>();
  const authorize = mock(
    (_id: string, path: string, signal: AbortSignal) =>
      new Promise<boolean>((resolve) => {
        pending.set(path, { resolve, signal });
      }),
  );
  try {
    await act(async () =>
      show({
        renderTimeline: renderer,
        authorizeTimelineFile: authorize,
        onOpenWorkspaceFile: () => {},
        projectEntries: () => [
          ...entries,
          ...["a-stalled", "z-c", "z-d", "z-e"].map((name) => writeFile(`user/${name}.txt`)),
        ],
      }),
    );
    expect(pending.size).toBe(4);
    const stalled = pending.get("user/a-stalled.txt")!;
    await act(async () => pending.get("user/note.txt")!.resolve(true));
    expect(pending.size).toBe(5);
    expect(context.turns[0]?.changedFiles.map(({ label }) => label)).toEqual(["note.txt"]);
    await act(async () => {
      timers[0]!();
    });
    expect(stalled.signal.aborted).toBe(true);
    await act(async () => stalled.resolve(true));
    expect(context.turns[0]?.changedFiles.map(({ label }) => label)).toEqual(["note.txt"]);
  } finally {
    timeout.mockRestore();
  }
});

// 关闭窗口和重绑授权身份都必须撤销旧 fileId；旧操作的迟到成功亦不能打开路径。
test("candidate removal and authorization identity changes retire in-flight and old opens", async () => {
  let finish: ((allowed: boolean) => void) | undefined;
  let questions = 0;
  const authorize = mock(async () => {
    if (++questions !== 2) return true;
    return new Promise<boolean>((resolve) => {
      finish = resolve;
    });
  });
  const opening = mock((_id: string, _path: string) => {});
  const props = { renderTimeline: renderer, authorizeTimelineFile: authorize, onOpenWorkspaceFile: opening };
  await act(async () => show(props));
  const old = context;
  const oldId = old.turns[0]!.changedFiles[0]!.fileId;
  act(() => old.actions.openWorkspaceFile?.(oldId));
  await act(async () => show({ ...props, projectEntries: () => entries.filter((item) => item !== fileEntry) }));
  expect(context.turns[0]?.changedFiles).toEqual([]);
  await act(async () => finish!(true));
  await act(async () => show(props));
  expect(context.turns[0]?.changedFiles[0]?.fileId).not.toBe(oldId);
  const granted = context;
  const grantedId = granted.turns[0]!.changedFiles[0]!.fileId;
  await act(async () => show({ ...props, authorizeTimelineFile: async () => false }));
  expect(context.turns[0]?.changedFiles).toEqual([]);
  act(() => granted.actions.openWorkspaceFile?.(grantedId));
  expect(opening).not.toHaveBeenCalled();
  expect(questions).toBe(3);
});

// 取消监听器同步运行；旧 renderer 的写草稿动作在监听器开始前就必须失效。
test("renderer abort listeners cannot write to the composer during retirement", async () => {
  let probes = 0;
  let aborted = false;
  const authorize = async (_id: string, _path: string, signal: AbortSignal) => {
    if (++probes === 1) return true;
    const old = context;
    return new Promise<boolean>((resolve) =>
      signal.addEventListener("abort", () => {
        aborted = true;
        old.actions.applySuggestedPrompt?.("retired draft");
        resolve(true);
      }),
    );
  };
  const open = mock((_id: string, _path: string) => {});
  const props = { renderTimeline: renderer, authorizeTimelineFile: authorize, onOpenWorkspaceFile: open };
  await act(async () => show(props));
  const old = context;
  act(() => old.actions.openWorkspaceFile?.(old.turns[0]!.changedFiles[0]!.fileId));
  const next: ChatTimelineRenderer = () => "Other renderer";
  await act(async () => show({ ...props, renderTimeline: next }));
  expect(aborted).toBe(true);
  expect(textarea()?.value).toBe("");
  expect(open).not.toHaveBeenCalled();
});

// ACP 会话换代是 renderer lease 身份的一部分；同一回合路径不应复用旧授权或旧端口。
test("retires file leases when the ACP session snapshot changes", async () => {
  const opening = mock((_id: string, _path: string) => {});
  const authorize = mock(async () => true);
  const props = { renderTimeline: renderer, authorizeTimelineFile: authorize, onOpenWorkspaceFile: opening };
  await act(async () => show(props));
  await act(async () => Bun.sleep(20));
  const old = context;
  const oldFile = old.turns[0]!.changedFiles[0]!;
  expect(oldFile.label).toBe("note.txt");
  await act(async () =>
    show({
      ...props,
      sessionState: { ...state, acpSessionId: "ses_timeline_next" },
    }),
  );
  expect(context.turns[0]?.changedFiles[0]?.fileId).not.toBe(oldFile.fileId);
  act(() => old.actions.openWorkspaceFile?.(oldFile.fileId));
  expect(opening).not.toHaveBeenCalled();
  expect(authorize).toHaveBeenCalledTimes(2);
  expect(context.turns[0]?.changedFiles[0]?.fileId).not.toBe(oldFile.fileId);
});

// 缺少宿主授权 scope 时仍可展示已证明文本，但不应创建或打开文件能力。
test("keeps renderer text while disabling file capabilities without an access scope", async () => {
  const opening = mock((_id: string, _path: string) => {});
  const authorize = mock(async () => true);
  await act(async () =>
    show({
      timelineAccessScope: undefined,
      renderTimeline: renderer,
      authorizeTimelineFile: authorize,
      onOpenWorkspaceFile: opening,
    }),
  );
  expect(context.turns[0]?.visibleResult.text).toContain("Answer");
  expect(context.turns[0]?.changedFiles).toEqual([]);
  expect(context.actions.openWorkspaceFile).toBeUndefined();
  expect(authorize).not.toHaveBeenCalled();
});
