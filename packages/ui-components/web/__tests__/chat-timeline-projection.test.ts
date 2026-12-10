import { expect, test } from "bun:test";
import type { SessionStateSnapshot, ThreadEntry } from "../chat/types";
import { projectTimeline } from "../chat/view/internal/timeline-projection";

const state: SessionStateSnapshot = {
  acpSessionId: "ses_fixture",
  sessionStatus: "ready",
  status: "responding",
  loading: { kind: "session/respond", since: 10 },
  canCancel: true,
  structuredMessages: [],
  activeTurnId: "live",
  activeTurnStatus: "running",
  pendingQuestions: new Map(),
  pendingUserActionTurnIds: ["live"],
  hasUnattributedPendingUserAction: true,
};
const error = {
  type: "AGENT_RUNTIME.REQUEST_FAILED",
  id: `err_${"1".repeat(32)}`,
  message: "The Agent request failed.",
} as const;
const user: ThreadEntry = { type: "user_message", id: "user-1", turnId: "live", content: "What changed?" };
const answer: ThreadEntry = {
  type: "assistant_message",
  id: "a#1",
  sourceEntryId: "a",
  turnId: "live",
  entryStatus: "completed",
  chunks: [{ type: "message", text: "Hello" }],
};
const options = {
  scope: "org/rcs/epoch",
  state,
  historyReady: true,
  hasEarlier: false,
  hasLater: false,
  resolveFiles: true,
  acceptPublicError: (value: unknown) => JSON.stringify(value) === JSON.stringify(error),
};

// 当前权威执行、历史未知、等待和同步不能混成一个枚举。
test("projects orthogonal turn facts and rejects synthetic replay terminals", () => {
  const history: ThreadEntry = { ...answer, id: "older", sourceEntryId: "older", turnId: "older" };
  const entries = [history, user, answer];
  const present = (next: SessionStateSnapshot) => projectTimeline({ ...options, state: next, entries }).turns;
  const [older, live] = present(state);
  expect(older?.presentation.outcome).toBe("unknown");
  expect(older?.presentation.waitingForUser).toBe(false);
  expect(live?.presentation).toEqual({
    outcome: "pending",
    waitingForUser: true,
    synchronization: "ready",
    completeness: "complete",
  });
  for (const activeTurnStatus of ["completed", "cancelled", "interrupted", "failed"] as const) {
    expect(present({ ...state, activeTurnStatus })[1]?.presentation.outcome).toBe(activeTurnStatus);
  }
  expect(present({ ...state, replayState: "active" })[1]?.presentation).toMatchObject({
    outcome: "unknown",
    synchronization: "replaying",
  });
  const replay = { ...answer, turnId: "turn_replay_fixture" };
  expect(
    projectTimeline({
      ...options,
      entries: [replay],
      state: { ...state, activeTurnId: replay.turnId, activeTurnStatus: "completed", replayState: "complete" },
    }).turns[0]?.presentation.outcome,
  ).toBe("unknown");
});

// 已知截断随着更早条目补齐消失，但同一回合位置与身份不变。
test("merges window boundaries without guessing legacy or losing error-only output", () => {
  const before = {
    type: "user_message",
    id: user.id,
    content: user.content,
    seq: 0,
    ts: 0,
    turnId: user.turnId,
  } as const;
  const after = {
    type: "assistant_message",
    id: "a#2",
    sourceEntryId: "a",
    chunks: [],
    seq: 2,
    ts: 0,
    turnId: "live",
  } as const;
  const cut = projectTimeline({ ...options, entries: [answer], before, after, hasEarlier: true, hasLater: true });
  const full = projectTimeline({
    ...options,
    entries: [user, { ...answer, id: "a", chunks: [{ type: "message", text: "Earlier" }] }, answer],
  });
  expect(cut.windowCompleteness).toBe("partial");
  expect(cut.turns[0]).toMatchObject({
    turnKey: full.turns[0]?.turnKey,
    partialBefore: true,
    partialAfter: true,
    presentation: { completeness: "partial" },
  });
  expect(full.turns[0]?.visibleResult.text).toBe("Earlier\n\nHello");
  expect(projectTimeline({ ...options, entries: [user, answer], historyReady: false }).windowCompleteness).toBe(
    "unknown",
  );

  const failure: ThreadEntry = {
    ...answer,
    id: "a#2#error",
    sourceEntryId: "a#2",
    turnId: null,
    chunks: [],
    entryStatus: "error",
    error: Object.assign({}, error, { internalReason: "private reason" }),
  };
  const segment: ThreadEntry = { ...answer, turnId: null };
  const legacy = projectTimeline({
    ...options,
    entries: [segment, { ...segment, id: "a#0" }, failure, { ...segment, id: "a#3", sourceEntryId: undefined }],
  });
  expect(legacy.turns.map((t) => t.visibleResult.text)).toEqual(["Hello\n\nHello", "", "Hello"]);
  expect(legacy.turns[1]).toMatchObject({
    publicError: error,
    presentation: { outcome: "unknown", completeness: "unknown" },
  });
});

// DTO 深层白名单不携带思考、上下文、程序、附件、工具请求或未获授权路径。
test("projects only visible text and privately scopes file candidates to a successful tool turn", () => {
  const secret = "redact-fixture";
  const entries: ThreadEntry[] = [
    {
      ...user,
      content: `Question <SYSTEM-REMINDER>${secret}</SYSTEM-REMINDER> [file](user/hidden.txt)`,
      images: [{ mimeType: "image/png", data: secret }],
      attachments: [{ name: secret, path: "user/secret.txt" }],
    },
    {
      ...answer,
      chunks: [
        { type: "thought", text: secret, visibility: "summary" },
        { type: "thought", text: secret, visibility: "hidden" },
        {
          type: "message",
          text: `# Hello\n\n\`\`\`openui\nroot = Stack([Button("Run", "primary", "${secret}")])\n\`\`\`\n\n**Done** <system-reminder>${secret}`,
        },
      ],
    },
    {
      type: "tool_call",
      toolCall: {
        id: "tool",
        turnId: "live",
        title: "write",
        status: "complete",
        rawInput: { file_path: "user/note.txt", secret },
        rawOutput: { secret },
        permissionRequest: { requestId: secret, options: [] },
        subEntries: [{ ...answer, chunks: [{ type: "message", text: secret }] }],
      },
    },
    {
      type: "tool_call",
      toolCall: { id: "old", title: "write", status: "complete", rawInput: { file_path: "user/unbound.txt" } },
    },
    {
      type: "tool_call",
      toolCall: {
        id: "bad",
        turnId: "live",
        title: "write",
        status: "complete",
        rawInput: { file_path: "../blocked.txt" },
      },
    },
    {
      type: "tool_call",
      toolCall: {
        id: "failed",
        turnId: "live",
        title: "write",
        status: "error",
        rawInput: { file_path: "user/failed.txt" },
      },
    },
  ];
  const projected = projectTimeline({ ...options, entries });
  const turn = projected.turns[0]!;
  expect(turn.userText).toBe("Question  file");
  expect(turn.visibleResult).toEqual({ text: "Hello\n\nDone" });
  expect(turn.changedFiles).toEqual([]);
  const serialized = JSON.stringify(projected.turns);
  for (const prohibited of [
    secret,
    "user/",
    "blocked.txt",
    "root =",
    "permissionRequest",
    "thought",
    "rawInput",
    "subEntries",
  ])
    expect(serialized).not.toContain(prohibited);
  expect(projected.files).toEqual([{ turnKey: turn.turnKey, path: "user/note.txt" }]);
});

// 未启用协议校验及协议拒绝的错误均不发布，公开字段不携带内部属性。
test("publishes only verified public error fields", () => {
  const valid = { ...answer, error: Object.assign({}, error, { detail: "private" }) } as ThreadEntry;
  const invalid = { ...answer, error: { ...error, message: "private" } } as ThreadEntry;
  expect(projectTimeline({ ...options, entries: [valid] }).turns[0]?.publicError).toEqual(error);
  expect(projectTimeline({ ...options, entries: [invalid] }).turns[0]?.publicError).toBeUndefined();
  expect(
    projectTimeline({ ...options, entries: [valid], acceptPublicError: undefined }).turns[0]?.publicError,
  ).toBeUndefined();
});

// continuation evidence 只标记自身回合，不得推断相邻回合的完整性。
test("keeps the visible right edge unknown when continuation evidence belongs to an earlier turn", () => {
  const previousUser: ThreadEntry = { type: "user_message", id: "u-a", turnId: "turn-a", content: "Earlier" };
  const previousAnswer: ThreadEntry = { ...answer, id: "a-a", turnId: "turn-a" };
  const latestUser: ThreadEntry = { type: "user_message", id: "u-b", turnId: "turn-b", content: "Latest" };
  const latestAnswer: ThreadEntry = { ...answer, id: "a-b", turnId: "turn-b" };
  const entries = [previousUser, previousAnswer, latestUser, latestAnswer];
  const project = (partialAfterTurnIds: readonly string[]) =>
    projectTimeline({ ...options, entries, hasLater: true, partialAfterTurnIds }).turns;

  expect(project(["turn-a"]).map((turn) => turn.presentation.completeness)).toEqual(["partial", "unknown"]);
  expect(project(["turn-b"]).map((turn) => turn.presentation.completeness)).toEqual(["complete", "partial"]);
  expect(
    projectTimeline({ ...options, entries, hasLater: false, partialAfterTurnIds: ["turn-a"] }).turns.map(
      (turn) => turn.presentation.completeness,
    ),
  ).toEqual(["complete", "complete"]);
});
