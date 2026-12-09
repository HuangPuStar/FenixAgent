import { looksLikeOpenUIProgram, type OpenUIDocument, splitOpenUI } from "@peri-code/sdk/openui";
import { fromMarkdown } from "mdast-util-from-markdown";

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

const pathChars = String.raw`\p{L}\p{M}\p{N}\p{S}_.%\-`;
const separator = String.raw`[\\/]`;
const lastPathChar = String.raw`[\p{L}\p{M}\p{N}\p{S}_%\-]`;
const bareRelativePath = `(?:[${pathChars}]+${separator})+[${pathChars}]*${lastPathChar}`;
const pathEnd = String.raw`(?=$|[\s.,;:!?，。；：！？、\])）】|])`;
const fileNoun = String.raw`\b(?:file(?:[ \t]+path)?|path|directory|workspace|folder)\b`;
const fileNounZh = `(?:工作区路径|文件路径|文件夹|工作区|文件|路径|目录)`;
const inlineMark = /^(?:\x60+|\*{1,3}|_{1,3}|~~)/;
const quotePairs = new Map([
  ['"', '"'],
  ["\x27", "\x27"],
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
  ["《", "》"],
  ["〈", "〉"],
  ["【", "】"],
]);
const openingMark = String.raw`(?=[\x60"\x27“‘「『《〈【*_~])`;
const labelMark = String.raw`(?:[\x60*_~]+(?=[ \t\r\n:：]|$))?`;
const colon = String.raw`(?:\\?:|：|&(?:colon|#0*58|#x0*3a);)`;
// A verb alone does not declare a file: e.g. “Open read/write mode”.
const fileDeclaration = new RegExp(
  [
    String.raw`${fileNoun}${labelMark}[ \t]*${colon}`,
    String.raw`${fileNoun}${labelMark}[ \t]+(?:(?:is(?:[ \t]+(?:at|under))?|at|named|called|under)\b${labelMark}|${openingMark})`,
    String.raw`\b(?:open|read|view|edit|save|download|upload)[ \t]+(?:the[ \t]+)?${fileNoun}${labelMark}(?=[ \t])`,
    String.raw`${fileNounZh}${labelMark}[ \t]*(?:(?:是|为|位于|${colon})|${openingMark})`,
    String.raw`(?:打开|读取|查看|下载)[ \t]*(?:文件|目录)${labelMark}`,
  ].join("|"),
  "giu",
);
// A Markdown line break can continue a field; a new paragraph or list item cannot.
const valueLayout = new RegExp(String.raw`${labelMark}[ \t]*`, "y");
const declaredEnd = String.raw`(?=$|[ \t]*(?:[\r\n.,;:!?，。；：！？、\])）】|]|$))`;
const bareLocator = new RegExp(`${bareRelativePath}${declaredEnd}`, "uy");
const fullBarePath = new RegExp(`^${bareRelativePath}$`, "u");
const bareComponent = new RegExp(`^[${pathChars}]+$`, "u");
const literalSegment = String.raw`${pathChars} ()（）\[\]&\x27`;
const literalTail = String.raw`[${literalSegment}]*(?:${lastPathChar}|[)）\]])`;
const literalPrefix = String.raw`(?:${separator}{1,2}|(?:[A-Za-z]:|\.{1,2}|~|user)${separator})`;
const rootedValue = `(?:${literalPrefix})(?:[${literalSegment}]+${separator})*${literalTail}`;
const rootedPath = new RegExp(`^${rootedValue}$`, "u");
const rootedLocator = new RegExp(`${rootedValue}${declaredEnd}`, "uy");
const quotedRoot = /^(?:[A-Za-z]:[\\/]+|[\\/]+)/;
const windowsRoot = /^(?:[A-Za-z]:[\\/]|\\\\)/;
const uriPrefix = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const punctuationAfterLiteral = /^[ \t]*(?:[.,;:!?，。；：！？、\])）】|]|$)/u;
const nonPathControl = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const quotedFileNameExtension = /\.[\p{L}][\p{L}\p{N}_-]*$/u;
const exactSlashProse = /^(?:and\/or|read\/write|input\/output|v?\d+(?:\.\d+)?\/\d+(?:\.\d+)?)$/i;
const afterKnownPath = new RegExp(pathEnd, "uy");
const slashProse =
  /(?:^|[ \t])(?:and\/or|read\/write|input\/output|v?\d+(?:\.\d+)?\/\d+(?:\.\d+)?)(?=$|[ \t.,;:!?，。；：！？、])/i;
const lineBreak = /\r\n?|\n/y;
const quotePrefix = /[ \t]*(?:>[ \t]*)*/y;
const fencePattern = /(?:\x60{3,}|~{3,})/;
const openingFence = /^(?:\x60{3,}|~{3,})/;
const inlineCodeSpan = /(?<!`)(`+)(?!`)([^\n]*?)(?<!`)\1(?!`)/g;

function readQuotePrefix(text: string, start: number) {
  quotePrefix.lastIndex = start;
  const prefix = quotePrefix.exec(text)?.[0] ?? "";
  return { start: start + prefix.length, depth: prefix.split(">").length - 1 };
}

function readWrapper(text: string) {
  const opener = inlineMark.exec(text)?.[0] ?? (quotePairs.has(text[0] ?? "") ? text[0] : undefined);
  return opener ? { opener, closer: quotePairs.get(opener) ?? opener } : undefined;
}

const han = /\p{Script=Han}/u;
const hanWordSegments = new Intl.Segmenter("zh", { granularity: "word" });

function compactPathComponent(part: string): boolean {
  if (!han.test(part)) return true;
  let words = 0;
  for (const segment of hanWordSegments.segment(part)) {
    if (segment.isWordLike && han.test(segment.segment) && ++words > 3) return false;
  }
  return true;
}

function isBarePath(value: string): boolean {
  if (!fullBarePath.test(value) || slashProse.test(value)) return false;
  // Unwrapped relative values are ambiguous in scripts without spaces. Only compact components stand alone.
  return value.split(/[\\/]/).every(compactPathComponent);
}

type PathWrapping = "none" | "format" | "literal";

function pathWrapping(opener: string): PathWrapping {
  return opener.startsWith("\x60") || quotePairs.has(opener) ? "literal" : "format";
}

function isQuotedPath(value: string): boolean {
  if (!value || nonPathControl.test(value) || exactSlashProse.test(value)) return false;
  const root = quotedRoot.exec(value)?.[0];
  if (!root && uriPrefix.test(value)) return false;
  const parts = value.slice(root?.length ?? 0).split(/[\\/]+/);
  const hasDirectory = parts.length > 1;
  if (hasDirectory && !parts[parts.length - 1]) parts.pop();
  // The declaration and literal wrapper provide intent; punctuation belongs to the filename.
  return !!(root || hasDirectory || quotedFileNameExtension.test(value)) && parts.every((part) => !!part.trim());
}

function closingWrapperIndex(line: string, opener: string, closer: string): number {
  let fallback = -1;
  const windows = windowsRoot.test(line.slice(opener.length));
  for (let end = line.indexOf(closer, opener.length); end !== -1; end = line.indexOf(closer, end + closer.length)) {
    if (opener.startsWith("\x60") && (line[end - 1] === "\x60" || line[end + closer.length] === "\x60")) continue;
    if (opener === '"' || opener === "\x27") {
      if (windows && opener === "\x22") return end;
      let escapes = 0;
      for (let previous = end - 1; line[previous] === "\\"; previous--) escapes++;
      if (escapes % 2 === 1) {
        // A rooted Windows directory can end in a separator, not an escaped quote.
        if (windows && punctuationAfterLiteral.test(line.slice(end + closer.length))) return end;
        if (quotedRoot.test(line.slice(opener.length, end))) fallback = end;
        continue;
      }
    }
    return end;
  }
  return fallback;
}

function isDeclaredPath(text: string, knownPaths?: ReadonlySet<string>, wrapping: PathWrapping = "none"): boolean {
  let value = text.trim();
  // Formatting may wrap inline code (or a quoted value) as a single Markdown field.
  for (let wrapper = readWrapper(value); wrapper; wrapper = readWrapper(value)) {
    const { opener, closer } = wrapper;
    if (value.length <= opener.length + closer.length || !value.endsWith(closer)) break;
    value = value.slice(opener.length, -closer.length).trim();
    if (wrapping !== "literal") wrapping = pathWrapping(opener);
  }
  if (knownPaths?.has(value) || rootedPath.test(value)) return true;
  // A code fence is not a quote around a path. Unanchored whitespace is prose unless independently identified.
  if (wrapping === "literal") return isQuotedPath(value);
  if (wrapping === "format") {
    const parts = value.split(/[\\/]+/);
    const parent = parts[0];
    if (
      parent &&
      bareComponent.test(parent) &&
      parts.every(compactPathComponent) &&
      !slashProse.test(value) &&
      isQuotedPath(value)
    )
      return true;
  }
  return isBarePath(value);
}

type MarkdownNode = {
  type: string;
  value?: string;
  children?: readonly MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};

function endsWithFileDeclaration(text: string) {
  for (const label of text.matchAll(fileDeclaration)) {
    valueLayout.lastIndex = label.index + label[0].length;
    if (valueLayout.exec(text) && valueLayout.lastIndex === text.length) return true;
  }
  return false;
}

function redactFencedFiles(text: string, knownPaths?: ReadonlySet<string>): string {
  if (!fencePattern.test(text) || text.search(fileDeclaration) === -1) return text;

  const stack: MarkdownNode[] = [fromMarkdown(text)];
  const ranges: { start: number; end: number }[] = [];
  while (stack.length > 0) {
    const children = stack.pop()?.children;
    if (!children) continue;
    for (const [index, node] of children.entries()) {
      if (node.children) stack.push(node);
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (node.type !== "code" || start === undefined || end === undefined || !node.value) continue;
      // Only a fenced code block and its immediately preceding label in the same AST container form a field.
      if (!openingFence.test(text.slice(start, start + 3))) continue;
      const previous = children[index - 1];
      if (previous?.type !== "paragraph" && previous?.type !== "heading") continue;
      const labelStart = previous.position?.start.offset;
      const labelEnd = previous.position?.end.offset;
      if (
        labelStart === undefined ||
        labelEnd === undefined ||
        !endsWithFileDeclaration(text.slice(labelStart, labelEnd))
      )
        continue;
      const path = node.value.trim();
      if (!path.includes("\n") && isDeclaredPath(path, knownPaths)) ranges.push({ start, end });
    }
  }
  let result = "";
  let copiedTo = 0;
  for (const { start, end } of ranges.sort((a, b) => a.start - b.start)) {
    result += text.slice(copiedTo, start);
    copiedTo = end;
  }
  return result + text.slice(copiedTo);
}

function declaredValueEnd(text: string, start: number, knownPaths?: ReadonlySet<string>): number | undefined {
  const remainder = text.slice(start);
  const wrapper = readWrapper(remainder);
  if (wrapper) {
    const { opener, closer } = wrapper;
    const line = remainder.split(/\r\n?|\n/, 1)[0] ?? "";
    const end = closingWrapperIndex(line, opener, closer);
    const wrapping = pathWrapping(opener);
    if (end !== -1 && isDeclaredPath(line.slice(opener.length, end), knownPaths, wrapping))
      return start + end + closer.length;
    // A streaming fragment may end before the closing quote or Markdown marker arrives.
    if (end === -1 && isDeclaredPath(line.slice(opener.length), knownPaths, wrapping)) return start + line.length;
  }
  let knownEnd = start;
  for (const path of knownPaths ?? []) {
    if (!text.startsWith(path, start) || start + path.length <= knownEnd) continue;
    afterKnownPath.lastIndex = start + path.length;
    if (afterKnownPath.test(text)) knownEnd = start + path.length;
  }
  if (knownEnd > start) return knownEnd;
  rootedLocator.lastIndex = start;
  const rooted = rootedLocator.exec(text)?.[0];
  if (rooted) return start + rooted.length;
  bareLocator.lastIndex = start;
  const value = bareLocator.exec(text)?.[0];
  if (value && isBarePath(value)) return start + value.length;
}

function redactDeclaredFiles(text: string, knownPaths?: ReadonlySet<string>): string {
  let result = "";
  let copiedTo = 0;
  let labelLine = 0;
  const breaks = /\r\n?|\n/g;
  let nextBreak = breaks.exec(text);
  for (const label of text.matchAll(fileDeclaration)) {
    while (nextBreak && nextBreak.index < label.index) {
      labelLine = breaks.lastIndex;
      nextBreak = breaks.exec(text);
    }
    if (label.index < copiedTo) continue;
    valueLayout.lastIndex = label.index + label[0].length;
    valueLayout.exec(text);
    const { depth } = readQuotePrefix(text, labelLine);
    let valueStart = valueLayout.lastIndex;
    lineBreak.lastIndex = valueStart;
    if (lineBreak.exec(text)) {
      const continuation = readQuotePrefix(text, lineBreak.lastIndex);
      if (continuation.depth !== depth) continue;
      valueStart = continuation.start;
    }
    const valueEnd = declaredValueEnd(text, valueStart, knownPaths);
    if (valueEnd === undefined) continue;
    result += text.slice(copiedTo, valueStart);
    copiedTo = valueEnd;
  }
  return result + text.slice(copiedTo);
}

const nestedInlineLocator = new RegExp(
  String.raw`(^|\s)(?:[${pathChars}]+${separator}){2,}[${pathChars}]*${lastPathChar}${pathEnd}`,
  "gu",
);
const structuralLocator = new RegExp(
  String.raw`(^|[\s\x60(["\x27=“‘])(?:user[\\/][^\s\x60<>\])"\x27，。；：！？、）】”’]+|(?:[${pathChars}]+${separator})+[${pathChars}]+\.[\p{L}][\p{L}\p{M}\p{N}\p{S}_%\-]*)(?=$|[\s\x60<>\])"\x27.,;:!?，。；：！？、）】”’])`,
  "gu",
);

function withoutFileLocators(text: string, knownPaths?: ReadonlySet<string>): string {
  return redactDeclaredFiles(redactFencedFiles(text, knownPaths), knownPaths)
    .replace(inlineCodeSpan, (_span, fence: string, content: string) => {
      const safe = content.replace(nestedInlineLocator, "$1");
      return safe.trim() ? `${fence}${safe}${fence}` : "";
    })
    .replace(structuralLocator, "$1");
}

const rawHtml = /<!--|<(\/?)(iframe|script|style|video|audio)\b[^>]*>|<\/?[A-Za-z][\w-]*\b[^>]*>/gi;

// Treat HTML wrappers as transparent to Markdown block parsing, but retain inline HTML tokenization.
// This allows wrapped code to be recognized without interpreting tag attributes as Markdown.
const transparentHtml = { extensions: [{ disable: { null: ["htmlFlow"] } }] };

function markdownCode(text: string, unwrapHtml = false) {
  const code: Array<{ start: number; end: number; inlineValue?: string }> = [];
  const stack: MarkdownNode[] = [fromMarkdown(text, unwrapHtml ? transparentHtml : undefined)];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.children) for (const child of node.children) stack.push(child);
    if (node.type !== "code" && node.type !== "inlineCode") continue;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    code.push({ start, end, inlineValue: node.type === "inlineCode" ? node.value?.trim() : undefined });
  }
  return code.reverse();
}

function stripHtml(
  text: string,
  code: ReturnType<typeof markdownCode>,
  phase: "opaque" | "wrappers" | "publication",
): string {
  let result = "";
  let copiedTo = 0;
  let index = 0;
  rawHtml.lastIndex = 0;
  for (let match = rawHtml.exec(text); match; match = rawHtml.exec(text)) {
    while (code[index] && code[index]!.end <= match.index) index++;
    const span = code[index];
    if (span && span.start >= copiedTo && span.start <= match.index) {
      // A tag-like literal can match beyond its fence; resume looking for actual HTML after the code.
      rawHtml.lastIndex = span.end;
      continue;
    }
    const comment = match[0] === "<!--";
    const opaque = comment || Boolean(match[2]);
    if (phase === "opaque" && (!opaque || match[1])) continue;
    if (phase === "wrappers" && opaque) continue;
    if (comment) {
      const end = text.indexOf("-->", rawHtml.lastIndex);
      rawHtml.lastIndex = end === -1 ? text.length : end + 3;
    } else if (match[2] && !match[1]) {
      const closing = new RegExp(String.raw`</\s*${match[2]}\s*>`, "gi");
      closing.lastIndex = rawHtml.lastIndex;
      rawHtml.lastIndex = closing.test(text) ? closing.lastIndex : text.length;
    }
    result += text.slice(copiedTo, match.index);
    copiedTo = rawHtml.lastIndex;
  }
  return result + text.slice(copiedTo);
}

function withoutRawHtml(text: string) {
  if (!text.includes("<")) return text;
  const code = markdownCode(text, true);
  const visible = stripHtml(text, code, "opaque");
  // Parse again after dropping opaque HTML: backticks in discarded bodies cannot delimit published code.
  return stripHtml(visible, visible === text ? code : markdownCode(visible, true), "wrappers");
}

function redactKnownInlineFiles(markdown: string, knownPaths?: ReadonlySet<string>): string {
  if (!knownPaths?.size || !markdown.includes("`")) return markdown;
  let result = "";
  let copiedTo = 0;
  for (const { start, end, inlineValue } of markdownCode(markdown)) {
    if (!inlineValue || !knownPaths.has(inlineValue)) continue;
    result += markdown.slice(copiedTo, start);
    copiedTo = end;
  }
  return result + markdown.slice(copiedTo);
}

function safeMarkdown(text: string, knownPaths?: ReadonlySet<string>): string {
  const unwrapped = withoutRawHtml(text.trim());
  const layout = unwrapped
    .replace(/^ {0,3}\[[^\]\n]+\]:[^\n]*(?:\n|$)/gm, "")
    .replace(/!?\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, "$1")
    .trim();
  // Match complete same-turn paths on the publication layout before generic rules can truncate them.
  // Ordinary wrappers no longer suppress real HTML blocks in this authoritative parse.
  const published = layout.includes("<") ? stripHtml(layout, markdownCode(layout), "publication").trim() : layout;
  const exact = redactKnownInlineFiles(published, knownPaths);
  const markdown = withoutFileLocators(exact, knownPaths)
    .replace(/\b(?:data|file|blob):(?!(?:[\x60*_~]+)(?=$|[\s.,;:!?，。；：！？、]))[^\s<>]+/gi, "")
    .replace(/(^|[\s`(["'=])(?:@?\.{0,2}\/|[A-Za-z]:[\\/])[^\s`<>\])"']*/gi, "$1")
    .trim();
  return markdown === exact ? markdown : redactKnownInlineFiles(markdown, knownPaths).trim();
}

function plainText(markdown: string): string {
  return markdown
    .replace(/^ {0,3}(?:\x60{3,}|~{3,}).*$/gm, "")
    .replace(/^ {0,3}(?:#{1,6}\s+|>\s?)/gm, "")
    .replace(/!?\[([^\]\n]+)\]\[[^\]\n]*\]/g, "$1")
    .replace(inlineCodeSpan, "$2")
    .replace(/(\*{1,3}|_{1,3}|~~)([^\n]+?)\1/g, "$2")
    .trim();
}

/** Keep OpenUI programs out of text even when the renderer rejects or has not finished parsing them. */
export function visibleFragment(raw: string, knownPaths?: ReadonlySet<string>): VisibleFragment {
  const text = withoutReminders(raw);
  const ui = splitOpenUI(text, false);
  if (ui.program !== null) {
    const before = safeMarkdown(ui.before, knownPaths);
    const after = safeMarkdown(ui.after, knownPaths);
    const markdown = [before, after].filter(Boolean).join("\n\n");
    return { markdown, plain: plainText(markdown), openUI: { ...ui, before, after } };
  }
  // Multiple/malformed fences and quoted examples must never expose DSL/action arguments.
  const safe = /(?:`{3,}|~{3,})\s*(?:openui(?:-lang)?|openu|openu?i?)\b/i.exec(text);
  const markdown = safeMarkdown(
    looksLikeOpenUIProgram(text) ? "" : safe ? text.slice(0, safe.index) : text,
    knownPaths,
  );
  return { markdown, plain: plainText(markdown) };
}
