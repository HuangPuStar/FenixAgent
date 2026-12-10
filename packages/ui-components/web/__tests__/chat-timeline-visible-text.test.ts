import { expect, test } from "bun:test";
import type { ThreadEntry } from "../chat/types";
import { projectTimeline } from "../chat/view/internal/timeline-projection";
import { visibleFragment } from "../chat/view/internal/timeline-visible-text";

const options = { scope: "org/rcs/epoch", historyReady: true, hasEarlier: false, hasLater: false };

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

// 同轮精确候选的内联代码不发布；其他回合或相似正文并不是文件凭据。
test("redacts exact inline file evidence before authorization", () => {
  const path = "Release #2 notes.md";
  const text = `Saved \`${path}\` and used \`Release #2\`.`;
  const [answer, file] = [
    { type: "assistant_message", id: "a", turnId: "t", chunks: [{ type: "message", text }] },
    {
      type: "tool_call",
      toolCall: { id: "write", turnId: "t", title: "write", status: "complete", rawInput: { file_path: path } },
    },
  ] satisfies ThreadEntry[];
  const projected = projectTimeline({ ...options, entries: [answer, file], resolveFiles: false });
  const turn = projected.turns[0]!;
  expect(turn.changedFiles).toEqual([]);
  expect(turn.visibleResult.text).toBe("Saved  and used Release #2.");
  expect(projected.fragments.get(turn.visibleResult)?.[0]?.markdown).toBe("Saved  and used `Release #2`.");
  expect(
    projectTimeline({ ...options, entries: [answer], resolveFiles: false }).turns[0]?.visibleResult.text,
  ).toContain(path);
});

// 无害泛型与 fenced 代码保留，实际 HTML/原始注释和文件定位器仍不可见。
test("preserves code angle brackets while removing HTML outside code", () => {
  const source = [
    "Use `Array<string>`.",
    "",
    "```ts",
    "type T = Array<number>;",
    "```",
    "",
    "<span>Continue.</span>",
    "<!-- private note -->",
    "<script>private body</script>",
  ].join("\n");
  const rich = visibleFragment(source);
  expect(rich.markdown).toContain("`Array<string>`");
  expect(rich.markdown).toContain("```ts\ntype T = Array<number>;\n```");
  for (const value of [...projectedText(source), rich.markdown]) {
    expect(value).toContain("Array<string>");
    expect(value).toContain("Array<number>");
    expect(value).toContain("Continue.");
    expect(value).not.toMatch(/private|<span>|<script>/);
  }
});

// CR、LF、CRLF均须保持引文层级；跨层换行不能把后续普通文本当成此声明。
test("preserves declaration line semantics for all newline styles", () => {
  for (const newline of ["\n", "\r\n", "\r"]) {
    const text = ["> File:", "> docs/README", "> File:", "> > docs/OTHER"].join(newline);
    expect(visibleFragment(text).markdown).not.toContain("README");
    expect(visibleFragment(text).markdown).toContain("docs/OTHER");
  }
});

// 普通 HTML 块可能使起初不是 Markdown 内联代码的文件名在清理后变成代码节点。
test("filters exact same-turn inline paths again after removing an HTML block", () => {
  const path = "Synthetic quarterly review (v2).md";
  const similar = "Synthetic quarterly review (v3).md";
  const text =
    "<div>\nCompleted: `" +
    path +
    "`. Keep `" +
    similar +
    "`.\n</div>\n\nUse `Array<string>`.\n\n<script>local fixture body</script>";
  const answer = {
    type: "assistant_message",
    id: "a",
    turnId: "t",
    chunks: [{ type: "message", text }],
  } satisfies ThreadEntry;
  const write = {
    type: "tool_call",
    toolCall: { id: "write", turnId: "t", title: "write", status: "complete", rawInput: { file_path: path } },
  } satisfies ThreadEntry;
  const project = (turnId: string) =>
    projectTimeline({
      ...options,
      entries: [answer, { ...write, toolCall: { ...write.toolCall, turnId } }],
      resolveFiles: false,
    });
  const same = project("t");
  const turn = same.turns[0]!;
  for (const visible of [turn.visibleResult.text, same.fragments.get(turn.visibleResult)?.[0]?.markdown]) {
    expect(visible).not.toContain(path);
    expect(visible).not.toMatch(/<\/?div>|local fixture body/);
    expect(visible).toContain("Completed:");
    expect(visible).toContain(similar);
    expect(visible).toContain("Array<string>");
  }
  expect(same.files).toEqual([]);
  expect(turn.changedFiles).toEqual([]);
  const other = project("other");
  expect(other.turns[0]?.visibleResult.text).toContain(path);
  expect(other.fragments.get(other.turns[0]!.visibleResult)?.[0]?.markdown).toContain(path);
});

// 同轮完整路径必须先于通用定位器过滤匹配，否则带空格的文件名会残留后半段。
test("does not leave a filename suffix after HTML unwrap and locator redaction", () => {
  const path = "user/notes/private suffix.md";
  const output = visibleFragment(`<div>\nCompleted: \`${path}\`. Continue.\n</div>`, new Set([path]));
  for (const visible of [output.plain, output.markdown]) {
    expect(visible).toBe("Completed: . Continue.");
  }
});

// 最终裁去先导空白会改变 Markdown 节点类型，也必须在发布前重审新显现的内联代码。
test("checks code spans revealed by final whitespace normalization", () => {
  const path = "Quarterly forecast (draft).md";
  const output = visibleFragment(`    \`${path}\` is ready.`, new Set([path]));
  expect(output.plain).toBe("is ready.");
  expect(output.markdown).toBe("is ready.");
});

// 只有精确同轮候选允许把可选 ./ 归一；相似文件名仍是普通文本。
test("normalizes ./ only when the full same-turn file path is known", () => {
  const path = "Release #2 notes.md";
  const similar = "Release #2 notes v2.md";
  const text = `Saved \`./${path}\` and kept \`./${similar}\`.`;
  const [answer, file] = [
    { type: "assistant_message", id: "a", turnId: "t", chunks: [{ type: "message", text }] },
    {
      type: "tool_call",
      toolCall: { id: "write", turnId: "t", title: "write", status: "complete", rawInput: { file_path: path } },
    },
  ] satisfies ThreadEntry[];
  const projected = projectTimeline({ ...options, entries: [answer, file], resolveFiles: false });
  const turn = projected.turns[0]!;
  expect(turn.visibleResult.text).toBe("Saved  and kept ./Release #2 notes v2.md.");
  expect(projected.fragments.get(turn.visibleResult)?.[0]?.markdown).toBe(
    "Saved  and kept `./Release #2 notes v2.md`.",
  );
  expect(visibleFragment(`File: ./Release #2 notes.md, Continue.`, new Set([path])).markdown).toBe("File: , Continue.");
  expect(visibleFragment(text).plain).toContain(`./${path}`);
});

// 普通独立斜杠属于行文；真实根路径仍从两个发布字段中移除。
test("preserves standalone slash prose while removing rooted file paths", () => {
  const output = visibleFragment("Use 1 / 2, not /private/work, for the ratio.");
  for (const displayed of [output.markdown, output.plain]) {
    expect(displayed).toContain("1 / 2");
    expect(displayed).not.toContain("/private/work");
  }
});

// 路径清理可能改变围栏语法，因此发布前要按最终 Markdown 重新清理 HTML。
test("strips comments exposed by path rewriting but preserves genuine code literals", () => {
  const exposed = [
    "~~~ts",
    'const value = "<tag>";',
    "~~~ user/private.ts",
    "<!-- synthetic hidden comment -->",
    "~~~",
    "After the example.",
  ].join("\n");
  const result = visibleFragment(exposed);
  for (const displayed of [result.markdown, result.plain]) {
    expect(displayed).toContain('const value = "<tag>";');
    expect(displayed).toContain("After the example.");
    expect(displayed).not.toContain("synthetic hidden comment");
  }

  const literal = visibleFragment(
    ["~~~~ts", 'const value = "<tag>";', "<!-- literal code comment -->", "~~~~", "After the example."].join("\n"),
  );
  expect(literal.markdown).toContain('const value = "<tag>";');
  expect(literal.markdown).toContain("<!-- literal code comment -->");
  expect(literal.plain).toContain("<!-- literal code comment -->");
});
