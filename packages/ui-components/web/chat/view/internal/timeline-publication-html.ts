import { type CompileContext, fromMarkdown, type Token } from "mdast-util-from-markdown";

/** Parsed Markdown positions, independent of the rich renderer. */
export type MarkdownNode = {
  type: string;
  value?: string;
  children?: readonly MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};

const opaqueHtmlNames = "iframe|script|style|video|audio";
const quotedAttributes = String.raw`(?:[^>"']|"[^"]*"|'[^']*')*`;
const rawHtml = new RegExp(
  String.raw`<!--|<(\/?)(${opaqueHtmlNames})(?![\w-])${quotedAttributes}>|<(\/?)([A-Za-z][\w-]*)(?![\w-])${quotedAttributes}>`,
  "gi",
);

// Treat wrappers as transparent to Markdown block parsing while still tokenizing inline HTML.
const transparentHtml = { extensions: [{ disable: { null: ["htmlFlow"] } }] };

/** Start and end offsets refer to the input passed to this parse, not to previously stripped text. */
export function markdownCode(text: string, unwrapHtml = false, closedFences?: Set<number>) {
  const code: Array<{ start: number; end: number; inlineValue?: string }> = [];
  const stack: MarkdownNode[] = [
    fromMarkdown(text, {
      ...(unwrapHtml ? transparentHtml : {}),
      mdastExtensions: closedFences && [
        {
          enter: {
            codeFencedFence(this: CompileContext, token: Token) {
              if (this.data.flowCodeInside) closedFences.add(token.end.offset);
            },
          },
        },
      ],
    }),
  ];
  while (stack.length > 0) {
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

type HtmlToken = { match: RegExpExecArray; end: number; opaque: boolean };

function* htmlOutsideCode(
  text: string,
  code: ReturnType<typeof markdownCode>,
  literalEnd?: () => number,
): Generator<HtmlToken> {
  const html = new RegExp(rawHtml);
  let index = 0;
  let copiedTo = 0;
  for (let match = html.exec(text); match; match = html.exec(text)) {
    const protectedTo = literalEnd?.() ?? 0;
    if (match.index < protectedTo) {
      html.lastIndex = protectedTo;
      continue;
    }
    while (code[index] && code[index]!.end <= match.index) index++;
    const span = code[index];
    if (span && span.start >= copiedTo && span.start <= match.index) {
      // The tag-like match can extend beyond its code; resume at the actual literal boundary.
      html.lastIndex = span.end;
      continue;
    }
    const comment = match[0] === "<!--";
    if (comment) {
      const end = text.indexOf("-->", html.lastIndex);
      html.lastIndex = end === -1 ? text.length : end + 3;
    } else if (match[2] && !match[1]) {
      const closing = new RegExp(String.raw`</\s*${match[2]}\s*>`, "gi");
      closing.lastIndex = html.lastIndex;
      html.lastIndex = closing.test(text) ? closing.lastIndex : text.length;
    }
    const opaque = comment || Boolean(match[2]);
    if (comment || (match[2] && !match[1])) copiedTo = html.lastIndex;
    yield { match, end: html.lastIndex, opaque };
  }
}

function stripHtml(
  text: string,
  code: ReturnType<typeof markdownCode>,
  phase: "opaque" | "wrappers" | "publication",
): string {
  let result = "";
  let copiedTo = 0;
  for (const { match, end, opaque } of htmlOutsideCode(text, code)) {
    if (phase === "opaque" && (!opaque || match[1])) continue;
    if (phase === "wrappers" && opaque) continue;
    result += text.slice(copiedTo, match.index);
    copiedTo = end;
  }
  return result + text.slice(copiedTo);
}

const opaqueHtmlTags = new RegExp(`^(?:${opaqueHtmlNames})$`, "i");
const attachedFenceHead = />[ \t]*(?:\x60{3,}|~{3,})/;
const attachedFenceTail = /(?:\x60{3,}|~{3,})[ \t]*(?<tags>(?:<\/[A-Za-z][\w-]*[ \t]*>[ \t]*)+)(?=[\r\n]|$)/g;
const wrapperEndTag = /<\/([A-Za-z][\w-]*)/g;
const voidHtmlTags = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

type Wrapper = { name: string; start: number; end: number; parent?: Wrapper };

function wrappersAfter(wrapper: Wrapper | undefined, token: HtmlToken, onClose?: (start: number) => void) {
  const { match, end, opaque } = token;
  const name = match[4]?.toLowerCase();
  if (opaque || !name) return wrapper;
  if (match[3]) {
    if (wrapper?.name !== name) return wrapper;
    onClose?.(wrapper.start);
    return wrapper.parent;
  }
  if (match[0].endsWith("/>") || voidHtmlTags.has(name)) return wrapper;
  return { name, start: match.index, end, parent: wrapper };
}

function separateFenceHeads(text: string, code: ReturnType<typeof markdownCode>) {
  if (!attachedFenceHead.test(text)) return text;
  const beforeFence = /[ \t]*(?=\x60{3,}|~{3,})/y;
  const afterLineStart = /^ {0,3}$/;
  let result = "";
  let copiedTo = 0;
  for (const { match, end, opaque } of htmlOutsideCode(text, code)) {
    if (opaque || !match[4] || match[3]) continue;
    beforeFence.lastIndex = end;
    if (!beforeFence.test(text)) continue;
    const prefix = text
      .slice(Math.max(0, match.index - 4), match.index)
      .split(/[\r\n]/)
      .at(-1)!;
    if (!afterLineStart.test(prefix)) continue;
    result += `${text.slice(copiedTo, end)}\n`;
    copiedTo = beforeFence.lastIndex;
  }
  return result + text.slice(copiedTo);
}

function unwrapFenceTails(text: string, code: ReturnType<typeof markdownCode>) {
  const candidates = [...text.matchAll(attachedFenceTail)].flatMap((tail) => {
    const tags = tail.groups!.tags!;
    const end = tail.index + tail[0].length;
    const names = [...tags.matchAll(wrapperEndTag)].map((tag) => tag[1]!.toLowerCase());
    if (names.some((name) => opaqueHtmlTags.test(name))) return [];
    return [{ start: end - tags.length, end, fence: tail.index, names }];
  });
  if (!candidates.length) return text;

  const nativePairs = new Set<number>();
  const nativeTags = [...htmlOutsideCode(text, code)];
  let wrapper: Wrapper | undefined;
  for (const token of nativeTags) wrapper = wrappersAfter(wrapper, token, (start) => nativePairs.add(start));

  // Do not hide literal lookalikes inside already paired wrappers, even in the probe. One such line must not
  // distort the Markdown parse of a subsequent real wrapper.
  wrapper = undefined;
  let tagIndex = 0;
  let resumedAt = 0;
  const rawTags = text.matchAll(rawHtml);
  let raw = rawTags.next();
  const possibleStarts = new Map<string, number>();
  const provisional = candidates.filter(({ start, end, names }) => {
    while (nativeTags[tagIndex] && nativeTags[tagIndex]!.match.index < start) {
      wrapper = wrappersAfter(wrapper, nativeTags[tagIndex++]!);
    }
    while (!raw.done && raw.value.index < start) {
      const [tag, , , close, name] = raw.value;
      if (name && !close && !tag.endsWith("/>") && !voidHtmlTags.has(name.toLowerCase())) {
        possibleStarts.set(name.toLowerCase(), raw.value.index);
      }
      raw = rawTags.next();
    }
    let enclosing = wrapper;
    const native = names.every((name) => {
      if (enclosing?.name !== name || nativePairs.has(enclosing.start)) return false;
      enclosing = enclosing.parent;
      return true;
    });
    if (!native) {
      // Subsequent open tags may be hidden in the original overlong span. A probe can test them, but they
      // are not pairing evidence until the previous repair exposes them outside its confirmed literal.
      if (!resumedAt || !names.every((name) => (possibleStarts.get(name) ?? -1) >= resumedAt)) return false;
    }
    resumedAt = end;
    return true;
  });

  if (!provisional.length) return text;

  // Mask candidate suffixes without shifting offsets. Only a parsed closing fence can propose a new boundary.
  let probe = "";
  let copiedTo = 0;
  const byEnd = new Map(provisional.map((tail) => [tail.end, tail]));
  for (const { start, end } of provisional) {
    probe += text.slice(copiedTo, start) + " ".repeat(end - start);
    copiedTo = end;
  }
  const boundaries = new Map<number, { tail: (typeof candidates)[number]; fenceStart: number }>();
  const closedFences = new Set<number>();
  const proposedCode = markdownCode(probe + text.slice(copiedTo), true, closedFences).map((span) => {
    const tail = byEnd.get(span.end);
    if (!tail || span.start >= tail.fence || !closedFences.has(span.end)) return span;
    boundaries.set(tail.start, { tail, fenceStart: span.start });
    return { ...span, end: tail.start };
  });
  if (!boundaries.size) return text;

  let result = "";
  copiedTo = 0;
  wrapper = undefined;
  let protectedTo = 0;
  let nativeIndex = 0;
  for (const token of htmlOutsideCode(text, proposedCode, () => protectedTo)) {
    const start = token.match.index;
    if (start < copiedTo) continue;
    const boundary = boundaries.get(start);
    if (!boundary) {
      wrapper = wrappersAfter(wrapper, token);
      continue;
    }
    const { tail, fenceStart } = boundary;
    let parent = wrapper;
    // A still-open, enclosing ordinary tag can close here; a wrapper already paired in the native parse cannot.
    const matches = tail.names.every((name) => {
      if (parent?.name !== name || parent.end > fenceStart || nativePairs.has(parent.start)) return false;
      parent = parent.parent;
      return true;
    });
    if (matches) {
      result += text.slice(copiedTo, start);
      copiedTo = tail.end;
      wrapper = parent;
    } else {
      // A masked lookalike is not permission to reinterpret the rest of the original literal as markup.
      while (code[nativeIndex] && code[nativeIndex]!.end <= start) nativeIndex++;
      const native = code[nativeIndex];
      if (native?.start === fenceStart) protectedTo = native.end;
    }
  }
  return result + text.slice(copiedTo);
}

/** Resolve ordinary wrapper/fence boundaries before opaque HTML can acquire tentative literal protection. */
export function withoutRawHtml(text: string) {
  if (!text.includes("<")) return text;
  const original = markdownCode(text, true);
  const heads = separateFenceHeads(text, original);
  const headCode = heads === text ? original : markdownCode(heads, true);
  const normalized = unwrapFenceTails(heads, headCode);
  const code = normalized === heads ? headCode : markdownCode(normalized, true);
  const visible = stripHtml(normalized, code, "opaque");
  if (visible === normalized) return stripHtml(visible, code, "wrappers");

  // Opaque text may itself contain fence markers. Re-evaluate the now-visible source, rather than
  // letting those markers decide whether a later wrapper has a valid closing fence.
  const visibleCode = markdownCode(visible, true);
  const finalized = unwrapFenceTails(visible, visibleCode);
  return finalized === visible
    ? stripHtml(visible, visibleCode, "wrappers")
    : stripHtml(finalized, markdownCode(finalized, true), "publication");
}

/** Recheck on the final layout; only literal spans in the final Markdown protect HTML from removal. */
export function stripPublicationHtml(text: string) {
  return text.includes("<") ? stripHtml(text, markdownCode(text), "publication").trim() : text;
}
