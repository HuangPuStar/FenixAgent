import { expect, test } from "bun:test";
import type { ThreadEntry } from "../chat/types";
import { projectTimeline } from "../chat/view/internal/timeline-projection";
import { visibleFragment } from "../chat/view/internal/timeline-visible-text";

const turnId = "fixture-turn";
const path = "user/notes/Synthetic quarterly review (v2).md";
const basename = "Synthetic quarterly review (v2).md";
const similar = "Synthetic quarterly review (v3).md";

function publish(text: string, candidateTurn = turnId, candidatePath = path) {
  const entries: ThreadEntry[] = [
    { type: "user_message", id: "user", turnId, content: text },
    { type: "assistant_message", id: "answer", turnId, chunks: [{ type: "message", text }] },
    {
      type: "tool_call",
      toolCall: {
        id: "write",
        turnId: candidateTurn,
        title: "write",
        status: "complete",
        rawInput: { file_path: candidatePath },
      },
    },
  ];
  const projected = projectTimeline({
    entries,
    scope: "fixture-scope",
    historyReady: true,
    hasEarlier: false,
    hasLater: false,
    resolveFiles: false,
  });
  const turn = projected.turns[0]!;
  expect(turn.changedFiles).toEqual([]);
  expect(projected.files).toEqual([]);
  expect(Object.keys(turn.visibleResult)).toEqual(["text"]);
  expect(turn.userText).toBe(turn.visibleResult.text);
  return { plain: turn.visibleResult.text, markdown: projected.fragments.get(turn.visibleResult)?.[0]?.markdown };
}

// 解包后的首行缩进不得使同轮精确定位器只删去路径开头。
test("redacts the entire same-turn locator after HTML and layout normalization", () => {
  for (const newline of ["\n", "\r\n", "\r"]) {
    for (const indent of ["", "    "]) {
      const input = ["<div>", `${indent}Completed: \`${path}\`. Continue.`, "</div>"].join(newline);
      expect(publish(input)).toEqual({ plain: "Completed: . Continue.", markdown: "Completed: . Continue." });
    }
  }
});

// 普通 HTML 块中的反引号内容随后仍须作为完整 Markdown 字面量发布。
test("retains inline generic syntax in a removed HTML wrapper", () => {
  expect(publish("<div>\nUse `Result<Widget>` and keep this sentence.\n</div>")).toEqual({
    plain: "Use Result<Widget> and keep this sentence.",
    markdown: "Use `Result<Widget>` and keep this sentence.",
  });
});

// 仅本轮定位器被拒绝，邻近普通文字、字面代码和其他回合的 basename 不被误删。
test("keeps literal code separate from ordinary and non-publishable HTML", () => {
  const text = [
    "<div>",
    `    Completed: \`${basename}\`. Compare \`${similar}\`.`,
    "<span>Keep this text.</span>",
    "<script>synthetic hidden body `</script>",
    "Use `Result<Widget>`.",
    "```ts",
    "type Example = Result<FencedWidget>;",
    'const literal = "<script>example</script>";',
    "```",
    "<!-- synthetic hidden comment -->",
    "<video>synthetic hidden media body</video>",
    "</div>",
  ].join("\n");
  const same = publish(text, turnId, basename);
  const other = publish(text, "other-turn", basename);
  for (const content of [same.plain, same.markdown]) expect(content).not.toContain(basename);
  for (const content of [other.plain, other.markdown]) expect(content).toContain(basename);
  for (const content of [same.plain, same.markdown, other.plain, other.markdown]) {
    expect(content).toContain(similar);
    expect(content).toContain("Keep this text.");
    expect(content).toContain("Result<Widget>");
    expect(content).toContain("Result<FencedWidget>");
    expect(content).toContain("<script>example</script>");
    expect(content).not.toMatch(/synthetic hidden|<span>|<div>|<video>/);
  }
});

// 未闭合反引号不能跨越实际 HTML 块，把其正文变为发布内容。
test("uses the final Markdown structure when raw HTML interrupts a provisional code span", () => {
  const source = "<div>\nUnfinished `\n<script>synthetic hidden ` body</script>\nContinue.\n</div>";
  for (const content of Object.values(publish(source))) {
    expect(content).toContain("Unfinished `");
    expect(content).toContain("Continue.");
    expect(content).not.toMatch(/synthetic hidden|<script>/);
  }
});

// 同行的普通结束标签只结束外壳，不能让真正的非发布 HTML 和完整同轮定位器混入代码。
test("publishes the same body for attached and detached wrapper tails", () => {
  for (const newline of ["\n", "\r\n", "\r"]) {
    for (const [start, end] of [
      ["```", "````"],
      ["~~~~", "~~~~~"],
    ]) {
      for (const attachHead of [false, true]) {
        const source = (tail: string, locator: string) =>
          [
            "Before the box.",
            "",
            attachHead ? `<div>${start}ts` : `<div>${newline}${start}ts`,
            'const inside = "<script>literal tag</script>";',
            "</div> is literal code here.",
            "",
            tail,
            `Done: \`${locator}\`. Compare \`${similar}\`. Use \`Result<Widget>\`.`,
            "<script>synthetic hidden script</script>",
            "<!-- synthetic hidden comment -->",
            "<style>synthetic hidden style</style>",
            "After the box.",
          ].join(newline);
        const attached = source(`${end}</DIV>`, path);
        const detached = source(`${end}${newline}</DIV>`, path);
        const after = publish(attached);
        const before = publish(detached);
        for (const result of [after, before]) {
          for (const value of Object.values(result)) {
            expect(value).toContain("Before the box.");
            expect(value).toContain("<script>literal tag</script>");
            expect(value).toContain("</div> is literal code here.");
            expect(value).toContain("Done: . Compare");
            expect(value).toContain(similar);
            expect(value).toContain("Result<Widget>");
            expect(value).toContain("After the box.");
            expect(value).not.toMatch(/quarterly review \(v2\)\.md|synthetic hidden|<\/?DIV>/);
          }
          expect(result.markdown).toContain(`${end}${newline}`);
        }
        for (const value of Object.values(publish(source(`${end}</DIV>`, basename), "other-turn", basename))) {
          expect(value).toContain(basename);
        }
      }
    }
  }
});

// 短围栏、不同种围栏和已闭合外壳里的同形行都不是可剥离的 HTML 边界。
test("keeps literal lookalikes without obscuring an adjacent genuine wrapper", () => {
  const text = [
    "<div>",
    "````ts",
    "~~~</div>",
    "```</div>",
    "````</div>",
    "const first = 1;",
    "````",
    "</div>",
    "",
    "<section>",
    "<aside>",
    "~~~ts",
    "const second = 2;",
    "~~~~</aside></section>",
    "",
    "<video>synthetic hidden media</video>",
    "After the boxes.",
  ].join("\n");
  const { plain, markdown } = publish(text);
  expect(plain).toContain("const first = 1;");
  expect(plain).toContain("const second = 2;");
  expect(plain).toContain("After the boxes.");
  expect(plain).not.toContain("synthetic hidden");
  expect(markdown).toContain("~~~</div>\n```</div>\n````</div>\nconst first = 1;");
  expect(markdown).toContain("~~~~\n");
  expect(markdown).not.toMatch(/synthetic hidden|<\/?(?:section|aside)>/);
  expect(publish("<div>\n````ts\n```</div>").markdown).toContain("```</div>");
});

// 不匹配任何外壳的同行标签不得篡改代码解释，或遮住后续真正外壳的边界。
test("discards unmatched fence-tail hints without consuming later prose or opaque HTML", () => {
  for (const head of ["```ts\n```</span>\nconst first = 1;\n```\n\n<div>", "<div>"]) {
    const text = [
      head,
      "```ts",
      "```</span>",
      "const second = 2;",
      "```</div>",
      "",
      "<style>synthetic hidden style</style>",
      "",
      "After the box.",
    ].join("\n");
    const { plain, markdown } = publish(text);
    expect(plain).toContain("const second = 2;");
    expect(plain).toContain("After the box.");
    expect(plain).not.toContain("synthetic hidden");
    expect(markdown).toContain("```</span>\nconst second = 2;\n```\n");
    expect(markdown).not.toMatch(/<\/?div>|synthetic hidden/);
  }
});

// 注释里的围栏不是第二个普通外壳的开启位置，移除正文后才可验证后续关闭位置。
test("cannot borrow fence markers from opaque bodies between wrappers", () => {
  const text = [
    "<div>",
    "~~~ts",
    "const first = 1;",
    "~~~~</div>",
    "<!-- synthetic hidden comment",
    "```ts",
    "-->",
    "<div>",
    "```ts",
    "const second = 2;",
    "```</div>",
    "<style>synthetic hidden style</style>",
    "After both boxes.",
  ].join("\n");
  const { plain, markdown } = publish(text);
  for (const value of [plain, markdown]) {
    expect(value).toContain("const first = 1;");
    expect(value).toContain("const second = 2;");
    expect(value).toContain("After both boxes.");
    expect(value).not.toMatch(/synthetic hidden|<\/?div>/);
  }
  expect(markdown).toContain("const second = 2;\n```\n");
});

// 标签名须完整匹配，属性中的 > 不能提前结束 HTML 标签扫描。
test("preserves custom hyphenated tag contents and handles greater-than signs inside attributes", () => {
  const custom = publish("<video-note>Visible after custom tag</video-note> trailing prose");
  for (const content of Object.values(custom)) {
    expect(content).toContain("Visible after custom tag");
    expect(content).toContain("trailing prose");
    expect(content).not.toContain("<video-note>");
  }

  for (const attribute of ['title="x > draft label"', "title='x > draft label'", "title=x"]) {
    const result = publish(`<span ${attribute}>Visible</span> trailing prose`);
    for (const content of Object.values(result)) {
      expect(content).toContain("Visible");
      expect(content).toContain("trailing prose");
      expect(content).not.toContain("draft label");
    }
  }

  const opaque = publish("<video>synthetic hidden media</video> After the media.");
  for (const content of Object.values(opaque)) {
    expect(content).toContain("After the media.");
    expect(content).not.toContain("synthetic hidden media");
  }

  const literals = publish(
    'Keep `<span title="x > label">inline literal</span>` and:\n\n```html\n<span title="x > label">fenced literal</span>\n```',
  );
  for (const content of Object.values(literals)) {
    expect(content).toContain('<span title="x > label">inline literal</span>');
    expect(content).toContain('<span title="x > label">fenced literal</span>');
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
