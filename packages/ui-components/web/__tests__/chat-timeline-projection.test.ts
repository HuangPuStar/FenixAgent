import { expect, test } from "bun:test";
import type { SessionStateSnapshot, ThreadEntry } from "../chat/types";
import { projectTimeline } from "../chat/view/internal/timeline-projection";
import { visibleFragment } from "../chat/view/internal/timeline-visible-text";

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
    error,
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

// 普通斜杠表达不应被当成无授权文件定位器。
test("preserves prose and strips file references", () => {
  expect(visibleFragment("Choose and/or use v2/3 to continue.").plain).toBe("Choose and/or use v2/3 to continue.");
  expect(visibleFragment("Read user/notes.txt or /private/work for the result.").plain).not.toContain("notes.txt");
  expect(visibleFragment("Read user/notes.txt or /private/work for the result.").plain).not.toContain("private");
  for (const value of ["The file is `packages/notes/README`.", "The file is `tools\\bin\\publish`."]) {
    const plain = visibleFragment(value).plain;
    expect(plain).not.toContain("README");
    expect(plain).not.toContain("publish");
  }
  expect(visibleFragment("Choose `and/or` or version `v2/3`.").plain).toBe("Choose and/or or version v2/3.");
});

function projectedText(text: string) {
  const entries: ThreadEntry[] = [
    { type: "user_message", id: "u", turnId: "t", content: text },
    { type: "assistant_message", id: "a", turnId: "t", chunks: [{ type: "message", text }] },
  ];
  const [turn] = projectTimeline({ ...options, entries, resolveFiles: false }).turns;
  expect(turn?.changedFiles).toEqual([]);
  return [turn?.userText, turn?.visibleResult.text];
}

// 明确的文件语境下，不论分隔符、引号和扩展名，定位器都不应进入展示 API。
test("redacts Unicode and ASCII file locators in both DTO fields", () => {
  const locators = [
    "docs/README",
    "tools\\publish",
    "docs/操作手册",
    "工具\\发布",
    "文档/ガイド/手册",
    "docs/Cafe\u0301",
  ];
  for (const locator of locators) {
    for (const format of [
      locator,
      `\`${locator}\``,
      `"${locator}"`,
      `“${locator}”`,
      `‘${locator}’`,
      `**${locator}**`,
    ]) {
      for (const lead of ["The file is ", "Open file ", "文件路径为", "目录："]) {
        const text = `${lead}${format}，继续操作。Choose and/or compare v2/3.`;
        for (const displayed of projectedText(text)) {
          expect(displayed).not.toContain(locator);
          expect(displayed).toContain("，继续操作。Choose and/or compare v2/3.");
        }
      }
    }
  }
  for (const [text, locator] of [
    ["路径是“文档/操作 手册（草案）”，继续。", "文档/操作 手册（草案）"],
    ["文件路径为 docs/📄手册。", "docs/📄手册"],
    ["The path is at `文档/사용자 안내서`.", "文档/사용자 안내서"],
    ["Results are in 附件/手册.草稿, enjoy.", "附件/手册.草稿"],
    ["See `资料/指导/索引` for details.", "资料/指导/索引"],
  ] as const) {
    for (const displayed of projectedText(text)) expect(displayed).not.toContain(locator);
  }
});

test("redacts a declared locator before Markdown formatting is projected", () => {
  for (const [input, locator] of [
    ["**文件路径：** `docs/操作手册`，继续核对。", "docs/操作手册"],
    ["**文件路径：** docs/操作手册，继续核对。", "docs/操作手册"],
    ["- **File:** ‘tools\\使用指南’\n- 继续核对。", "tools\\使用指南"],
    ["**File path**:\r\n  **`tools\\使用指南`**\r\n继续核对。", "tools\\使用指南"],
    ["文件路径：\n`docs/操作手册`\n继续核对。", "docs/操作手册"],
    ["> **路径：**\n> 『文档/操作手册』，继续核对。", "文档/操作手册"],
    ["文件路径：『文档/操作手册』，继续核对。", "文档/操作手册"],
    ["文件路径：\n```text\ndocs/操作手册\n```\n继续核对。", "docs/操作手册"],
    ["路径：\n\x60文档/操作手册", "文档/操作手册"],
    ["- **File:** ‘/tmp/folder/user guide’\n- 继续核对。", "/tmp/folder/user guide"],
  ] as const) {
    for (const displayed of projectedText(input)) {
      expect(displayed).not.toContain(locator);
      if (input.includes("继续核对。")) expect(displayed).toContain("继续核对。");
    }
    expect(visibleFragment(input).markdown).not.toContain(locator);
  }
  expect(visibleFragment("- **File:** ‘tools\\使用指南’\n- 继续核对。").markdown).toContain("**File:**");
});

test("matches a declared single-path fence inside the same Markdown quote container", () => {
  const locator = "docs/操作手册";
  for (const quote of ["> ", "> > ", ">> "]) {
    for (const fence of ["```", "~~~"]) {
      for (const newline of ["\n", "\r\n"]) {
        const input = ["**文件路径：**", `${fence}text`, locator, `${fence}${fence[0]}`, "继续核对。"]
          .map((line) => quote + line)
          .join(newline);
        for (const displayed of projectedText(input)) {
          expect(displayed).not.toContain(locator);
          expect(displayed).toContain("继续核对。");
        }
        const rich = visibleFragment(input).markdown;
        expect(rich).not.toContain(locator);
        expect(rich).toContain(`${quote}继续核对。`);
      }
    }
  }
  const differentContainer = ["> **文件路径：**", "> ```text", "> > 模式/名称", "> ```"].join("\n");
  expect(visibleFragment(differentContainer).markdown).toContain("模式/名称");
  const prose = ["> File:", "> ~~~text", "> read/write", "> ~~~", "> Continue."].join("\n");
  expect(visibleFragment(prose).markdown).toContain("read/write");
});

test("redacts a declared fenced path when a Markdown quote ends without a closing marker", () => {
  const locator = "docs/操作手册";
  for (const [quote, outer] of [
    ["> ", ""],
    ["> > ", "> "],
  ] as const) {
    for (const fence of ["```", "~~~"]) {
      for (const gap of [[], [quote]]) {
        const input = [
          ...["**文件路径：**", `${fence}text`, ...gap.map(() => ""), locator].map((line) => quote + line),
          ...gap,
          outer,
          `${outer}继续核对。`,
        ].join("\n");
        for (const displayed of projectedText(input)) {
          expect(displayed).not.toContain(locator);
          expect(displayed).toContain("继续核对。");
        }
        const rich = visibleFragment(input).markdown;
        expect(rich).not.toContain(locator);
        expect(rich.endsWith(`${outer}继续核对。`)).toBe(true);
      }
    }
  }
});

test("uses Markdown node boundaries instead of treating an outer indented example as a quote", () => {
  const locator = "docs/操作手册";
  for (const [quote, outer] of [
    ["> ", ""],
    ["> > ", "> "],
  ] as const) {
    for (const fence of ["```", "~~~"]) {
      for (const example of [`> ${fence}`, "> 保留该示例。"]) {
        const input = [
          `${quote}**文件路径：**`,
          `${quote}${fence}text`,
          `${quote}${locator}`,
          quote.trimEnd(),
          `${outer}    ${example}`,
          outer.trimEnd(),
          `${outer}继续核对。`,
        ].join("\n");
        for (const displayed of [...projectedText(input), visibleFragment(input).markdown]) {
          expect(displayed).not.toContain(locator);
          expect(displayed).toContain(example);
          expect(displayed).toContain("继续核对。");
        }
      }
      for (const prose of ["Use read/write mode before continuing.", "Compare input/output and/or v2/3"]) {
        const input = [
          `${quote}**文件路径：**`,
          `${quote}${fence}text`,
          `${quote}${prose}`,
          outer.trimEnd(),
          `${outer}继续核对。`,
        ].join("\n");
        for (const displayed of [...projectedText(input), visibleFragment(input).markdown]) {
          expect(displayed).toContain(prose);
          expect(displayed).toContain("继续核对。");
        }
      }
    }
  }
});

test("distinguishes a declared path from prose without enumerating domain vocabulary", () => {
  for (const text of [
    "Compare upload/download modes before continuing.",
    "商品冲突：请选择新建/删除模式后继续。",
    "Select purchase/refund modes",
    "upload/download modes",
  ]) {
    for (const fence of ["```", "~~~"]) {
      const input = ["> **File:**", ">", `> ${fence}text`, `> ${text}`, `> ${fence}`, "> 继续核对。"].join("\n");
      for (const displayed of [...projectedText(input), visibleFragment(input).markdown]) {
        expect(displayed).toContain(text);
        expect(displayed).toContain("继续核对。");
      }
    }
  }
  for (const path of ["./我的资料/操作 手册", "“团队文档/操作 手册”", "‘日本語/操作 手順’"]) {
    const input = `**File:**\n\x60\x60\x60text\n${path}\n\x60\x60\x60\nContinue.`;
    for (const displayed of [...projectedText(input), visibleFragment(input).markdown]) {
      expect(displayed).not.toContain(path.slice(1, -1));
      expect(displayed).toContain("Continue.");
    }
  }
});

test("redacts the complete report path using only exact same-turn tool evidence", () => {
  const path = "docs/操作 手册";
  for (const text of [`File: ${path}, continue.`, `File:\n\x60\x60\x60text\n${path}\n\x60\x60\x60\nContinue.`]) {
    const messages: ThreadEntry[] = [
      { type: "user_message", id: "u", turnId: "live", content: text },
      { type: "assistant_message", id: "a", turnId: "live", chunks: [{ type: "message", text }] },
    ];
    const file: Extract<ThreadEntry, { type: "tool_call" }> = {
      type: "tool_call",
      toolCall: { id: "tool", turnId: "live", title: "write", status: "complete", rawInput: { file_path: path } },
    };
    const result = projectTimeline({ ...options, entries: [...messages, file], resolveFiles: false });
    const turn = result.turns[0]!;
    for (const displayed of [
      turn.userText,
      turn.visibleResult.text,
      result.fragments.get(turn.visibleResult)?.[0]?.markdown,
    ]) {
      expect(displayed).not.toContain(path);
      expect(displayed).not.toContain("手册");
      expect(displayed?.toLowerCase()).toContain("continue.");
    }
    expect(turn.changedFiles).toEqual([]);
    expect(result.files).toEqual([]);
    const otherTurn = { ...file, toolCall: { ...file.toolCall, turnId: "other" } };
    const unrelated = projectTimeline({ ...options, entries: [...messages, otherTurn], resolveFiles: false });
    expect(unrelated.turns[0]?.visibleResult.text).toContain(path);
  }
});

test("uses quotes and roots as complete path boundaries without consuming compact CJK prose", () => {
  for (const locator of ["docs/操作, 手册", "文档/安装，配置 手册(草案)", "docs/操作; 手册"]) {
    for (const input of [`File: “${locator}”, Continue.`, `File:\n~~~text\n“${locator}”\n~~~\nContinue.`]) {
      for (const displayed of [...projectedText(input), visibleFragment(input).markdown]) {
        expect(displayed).not.toContain(locator);
        expect(displayed).toContain("Continue.");
      }
    }
  }
  for (const locator of ["./我的资料/操作 手册", "../我的资料/操作 手册", "C:\\my documents\\release notes"]) {
    const input = `File: ${locator}, Continue.`;
    for (const displayed of [...projectedText(input), visibleFragment(input).markdown]) {
      expect(displayed).not.toContain(locator);
      expect(displayed?.trim()).toBe("File: , Continue.");
    }
  }
  for (const prose of ["请核对预审/复核两种模式", "请选择新建/删除模式后继续", "未经审批不能通过/公开结果"]) {
    for (const input of [`File: ${prose}。`, `File:\n~~~text\n${prose}\n~~~\nContinue.`]) {
      for (const displayed of [...projectedText(input), visibleFragment(input).markdown])
        expect(displayed).toContain(prose);
    }
  }
  for (const compact of ["資料/索引", "团队文档/操作手册"]) {
    for (const displayed of projectedText(`File: ${compact}, Continue.`)) {
      expect(displayed).not.toContain(compact);
      expect(displayed).toContain("Continue.");
    }
  }
});

test("uses a complete literal path shape independent of filename punctuation", () => {
  for (const locator of [
    "docs/Release #2 notes",
    "docs/Contact @ ops",
    "docs/费用=计划{新版}+记录",
    "docs/O\x27Reilly, revised notes",
    "C:\\my documents\\release, review notes",
    "\\\\server\\team share\\release, review #2",
    "Release #2 notes.md",
  ]) {
    for (const [left, right] of [
      ["\x22", "\x22"],
      ["“", "”"],
      ["『", "』"],
      ["\x60", "\x60"],
    ]) {
      for (const input of [
        `File: ${left}${locator}${right}, Continue.`,
        `**File:**\n~~~text\n${left}${locator}${right}\n~~~\nContinue.`,
      ]) {
        for (const displayed of [...projectedText(input), visibleFragment(input).markdown]) {
          expect(displayed).not.toContain(locator);
          expect(displayed).toContain("Continue.");
        }
      }
    }
  }
  const escaped = String.raw`File: "docs/Release \"draft\" #2", Continue.`;
  for (const displayed of [...projectedText(escaped), visibleFragment(escaped).markdown]) {
    expect(displayed).not.toContain("Release");
    expect(displayed).not.toContain("draft");
    expect(displayed).toContain("Continue.");
  }
  expect(visibleFragment("File: ‘read/write’, Continue.").plain).toContain("read/write");
  expect(visibleFragment("File: ‘https://example.test/resource’, Continue.").plain).toContain("https://");
});

test("closes the path value before later quotations and preserves genuine emphasis", () => {
  const suffix = `Continue with the "draft" on Monday.`;
  for (const locator of ["C:\\my documents\\release #2\\", "\\\\server\\team share\\release #2\\"]) {
    for (const separator of [", ", " "]) {
      const input = `File: "${locator}"${separator}${suffix}`;
      for (const displayed of [...projectedText(input), visibleFragment(input).markdown]) {
        expect(displayed).not.toContain(locator);
        expect(displayed).toContain(suffix);
      }
    }
  }
  for (const [wrapped, locator] of [
    ["“docs//Release #2 notes”", "docs//Release #2 notes"],
    ["“//docs//Release #2 notes//”", "//docs//Release #2 notes//"],
    ["**docs/Release, revised notes**", "docs/Release, revised notes"],
  ] as const) {
    for (const input of [`File: ${wrapped}, ${suffix}`, `File:\n~~~text\n${wrapped}\n~~~\n${suffix}`]) {
      for (const displayed of [...projectedText(input), visibleFragment(input).markdown]) {
        expect(displayed).not.toContain(locator);
        expect(displayed).toContain(suffix);
      }
    }
  }
  const prose = "Compare upload/download modes before continuing.";
  expect(visibleFragment(`File: **${prose}**`).plain).toContain(prose);
});

test("keeps ordinary slash prose in both DTO fields without a file declaration", () => {
  for (const [source, expected] of [
    ["Open read/write mode before continuing.", "Open read/write mode before continuing."],
    ["Use file read/write mode.", "Use file read/write mode."],
    ["The file is read/write protected.", "The file is read/write protected."],
    ["**File:**\n\nInput/output belongs to another paragraph.", "File:\n\nInput/output belongs to another paragraph."],
    ["Open `read/write` mode.", "Open read/write mode."],
    ["Read and/or compare v2/3.", "Read and/or compare v2/3."],
    ["打开读/写模式；选择读/写模式。", "打开读/写模式；选择读/写模式。"],
  ] as const) {
    expect(projectedText(source)).toEqual([expected, expected]);
  }
});
