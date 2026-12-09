import { expect, test } from "bun:test";
import type { ThreadEntry } from "../chat/types";
import { projectTimeline } from "../chat/view/internal/timeline-projection";

const turnId = "fixture-turn";
const path = "user/notes/Synthetic quarterly review (v2).md";
const basename = "Synthetic quarterly review (v2).md";
const similar = "Synthetic quarterly review (v3).md";

function publish(text: string, candidateTurn = turnId, candidatePath = path) {
  const entries: ThreadEntry[] = [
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
