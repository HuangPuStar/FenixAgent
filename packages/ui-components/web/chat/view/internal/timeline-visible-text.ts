import { looksLikeOpenUIProgram, type OpenUIDocument, splitOpenUI } from "@peri-code/sdk/openui";

/** Rich fragments never cross the slot boundary. */
export interface VisibleFragment {
  markdown: string;
  plain: string;
  openUI?: OpenUIDocument;
}

// A truncated reminder must fail closed even when it starts after visible text.
function withoutReminders(text: string) {
  return text
    .replace(/<system-reminder\b[^>]*>[\s\S]*?(?:<\/system-reminder\s*>|$)/gi, "")
    .replace(/<\/?system-reminder\b[^>]*$/gi, "");
}

function safeMarkdown(text: string): string {
  return text
    .replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(
      /<(?:iframe|script|style|video|audio)\b[^>]*>[\s\S]*?(?:<\/\s*(?:iframe|script|style|video|audio)\s*>|$)/gi,
      "",
    )
    .replace(/<\/?[A-Za-z][\w-]*\b[^>]*>/g, "")
    .replace(/^ {0,3}\[[^\]\n]+\]:[^\n]*(?:\n|$)/gm, "")
    .replace(/!?\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, "$1")
    .replace(/\b(?:data|file|blob):[^\s<>]+/gi, "")
    .replace(/(^|[\s`(["'=])(?:@?\.{0,2}\/|[A-Za-z]:[\\/]|[A-Za-z_][\w.-]*\/)[^\s`<>\])"']*/gi, "$1")
    .trim();
}

function plainText(markdown: string): string {
  return markdown
    .replace(/^ {0,3}(?:\x60{3,}|~{3,}).*$/gm, "")
    .replace(/^ {0,3}(?:#{1,6}\s+|>\s?)/gm, "")
    .replace(/!?\[([^\]\n]+)\]\[[^\]\n]*\]/g, "$1")
    .replace(/(\*{1,3}|_{1,3}|\x60+|~~)([^\n]+?)\1/g, "$2")
    .trim();
}

/** Keep OpenUI programs out of text even when the renderer rejects or has not finished parsing them. */
export function visibleFragment(raw: string): VisibleFragment {
  const text = withoutReminders(raw);
  const ui = splitOpenUI(text, false);
  if (ui.program !== null) {
    const before = safeMarkdown(ui.before);
    const after = safeMarkdown(ui.after);
    const markdown = [before, after].filter(Boolean).join("\n\n");
    return { markdown, plain: plainText(markdown), openUI: { ...ui, before, after } };
  }
  // Multiple/malformed fences and quoted examples must never expose DSL/action arguments.
  const safe = /(?:`{3,}|~{3,})\s*(?:openui(?:-lang)?|openu|openu?i?)\b/i.exec(text);
  const markdown = safeMarkdown(looksLikeOpenUIProgram(text) ? "" : safe ? text.slice(0, safe.index) : text);
  return { markdown, plain: plainText(markdown) };
}
