/** Grok's complete speech vocabulary. Names are literal, lower-case and take no attributes. */
export const speechCues = {
  inline: [
    "pause",
    "long-pause",
    "hum-tune",
    "laugh",
    "chuckle",
    "giggle",
    "cry",
    "tsk",
    "tongue-click",
    "lip-smack",
    "breath",
    "inhale",
    "exhale",
    "sigh",
  ],
  paired: [
    "soft",
    "whisper",
    "loud",
    "build-intensity",
    "decrease-intensity",
    "higher-pitch",
    "lower-pitch",
    "slow",
    "fast",
    "sing-song",
    "singing",
    "emphasis",
  ],
} as const;

/** Just the positioned parts of a Markdown tree, supplied by each consumer's existing GFM parser. */
interface MarkdownNode {
  type: string;
  value?: string | undefined;
  children?: MarkdownNode[] | undefined;
  position?:
    | {
        start: { offset?: number | undefined };
        end: { offset?: number | undefined };
      }
    | undefined;
}

/** A literal directive confirmed against the original source and its Markdown context. */
export interface SpeechCue {
  readonly kind: "inline" | "open" | "close";
  readonly name: string;
  readonly text: string;
  /** The opening source offset identifies a pair even when one end is inside an omitted action. */
  readonly pair: number;
}

interface Marker extends SpeechCue {
  readonly start: number;
  readonly end: number;
  readonly ownBlock: boolean;
}

/** The text is for plain excerpts. Render the tree directly so deleting a cue cannot create Markdown. */
export interface SpeechMarkup<Tree> {
  readonly tree: Tree;
  readonly source: string;
  readonly text: string;
  readonly cues: ReadonlyMap<MarkdownNode, SpeechCue>;
}

const token = new RegExp(
  "\\[(" +
    speechCues.inline.join("|") +
    ")\\]|<(/?)(" +
    speechCues.paired.join("|") +
    ")>",
  "g",
);
const protectedNodes = new Set([
  "code",
  "inlineCode",
  "image",
  "imageReference",
  "link",
  "linkReference",
  "definition",
  "footnoteReference",
]);
const possibleCue = new RegExp(token.source);

/** Skip Markdown work entirely for messages with no literal candidates. */
export function hasSpeechCue(source: string): boolean {
  return possibleCue.test(source);
}

// ===========================================
// Recognition
// ===========================================

/** Only text leaves and exact, individual HTML tokens can contribute markers. */
function prose(
  node: MarkdownNode,
  source: string,
  allowed: Uint8Array,
  paragraphs: Set<number>,
): void {
  if (protectedNodes.has(node.type)) return;
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start !== undefined && end !== undefined) {
    if (node.type === "paragraph") paragraphs.add(start);
    if (node.type === "text") {
      allowed.fill(1, start, end);
      protectFilenames(source.slice(start, end), start, allowed);
    }
    if (
      node.type === "html" &&
      node.value === source.slice(start, end) &&
      /^<\/?[a-z-]+>$/.test(node.value)
    )
      allowed.fill(2, start, end);
  }
  if (node.children)
    for (const child of node.children)
      prose(child, source, allowed, paragraphs);
}

/** Backslash escapes apply to source characters, before Markdown decodes escapes and entities. */
function escaped(source: string, start: number): boolean {
  let index = start;
  while (source[index - 1] === "\\") index--;
  return (start - index) % 2 === 1;
}

/** Protect bare paths and filenames, which can contain literal square brackets outside links. */
function protectFilenames(
  source: string,
  offset: number,
  allowed: Uint8Array,
): void {
  for (const match of source.matchAll(/[^\s<>()]+/gu)) {
    const word = match[0];
    if (
      word.includes("[") &&
      (/[/\\@]/.test(word) ||
        /\.[\p{L}\p{N}_-]{1,24}(?:[?#].*)?["'”’»，。！？,.;:!]*$/u.test(word))
    )
      allowed.fill(0, offset + match.index, offset + match.index + word.length);
  }
}

/** Commit a run of nested styles only when the entire stack closes in order. */
function markers<Tree extends MarkdownNode>(
  source: string,
  parse: (markdown: string) => Tree,
): Marker[] {
  const matches = Array.from(source.matchAll(token));
  if (!matches.length) return [];
  // A standalone custom tag can start an HTML block. Break its name during discovery, keeping
  // offsets and '<' delimiters intact so code, links and the ends of bare URLs remain protected.
  let probe: string[] | undefined;
  for (const match of matches) {
    if (!match[3]) continue;
    let next = match.index + match[0].length;
    while (source[next] === " " || source[next] === "\t") next++;
    if (
      next === source.length ||
      source[next] === "\r" ||
      source[next] === "\n"
    )
      (probe ??= source.split(""))[match.index + 1] = ";";
  }
  const sample = probe?.join("") ?? source;
  const allowed = new Uint8Array(source.length);
  const paragraphs = new Set<number>();
  prose(parse(sample), sample, allowed, paragraphs);
  const result: Marker[] = [];
  const stack: Marker[] = [];
  const pending: Marker[] = [];
  let prefix = -1;
  for (const match of matches) {
    const text = match[0];
    const start = match.index;
    const end = start + text.length;
    const inline = match[1];
    const name = inline ?? match[3]!;
    if (!allowed[start] || !allowed[end - 1] || escaped(source, start))
      continue;
    // A marker alone at the start of a paragraph must not turn the next block (e.g. indented
    // code, a reference definition or a table) into a continuation of that paragraph.
    const leading =
      paragraphs.has(start) ||
      (prefix >= 0 && !source.slice(prefix, start).trim());
    prefix = leading ? end : -1;
    const ownBlock = leading && /^[ \t]*[\r\n]/.test(source.slice(end));
    const marker = { start, end, text, name, ownBlock };
    if (inline) {
      if (
        allowed[start] !== 1 ||
        source[end] === "(" ||
        source[start - 1] === "[" ||
        source[end] === "]"
      )
        continue;
      result.push({ ...marker, kind: "inline", pair: start });
    } else if (source[start - 1] !== "<" && source[end] !== ">") {
      if (match[2]) {
        const opening = stack.pop();
        if (opening?.name !== name) {
          stack.length = 0;
          pending.length = 0;
          continue;
        }
        pending.push({ ...marker, kind: "close", pair: opening.start });
        if (!stack.length) {
          result.push(...pending);
          pending.length = 0;
        }
      } else {
        const opening: Marker = { ...marker, kind: "open", pair: start };
        stack.push(opening);
        pending.push(opening);
      }
    }
  }
  return result.sort((a, b) => a.start - b.start);
}

// ===========================================
// Presentation
// ===========================================

/** Two adjacent inline tokens cannot start a GFM HTML block, even on their own line. */
const boundary = "<x><x>";

interface Boundary {
  readonly marker: Marker;
  readonly before: string;
  readonly after: string;
}

/** Remove a cue-only line or one redundant separator. Adjacent cues share the same visible prefix. */
function separators(text: string, source: string, marker: Marker): Boundary {
  const { end } = marker;
  const left = text.at(-1) ?? "\n";
  const right = source[end] ?? "\n";
  const indent = /(?:^|[\r\n])([ \t]{0,3})$/.exec(text.slice(-4))?.[1];
  if (indent !== undefined) {
    let next = end;
    while (source[next] === " " || source[next] === "\t") next++;
    if (next === source.length || /[\r\n]/.test(source[next]!)) {
      const line = source.startsWith("\r\n", next) ? 2 : 1;
      const last =
        next === source.length || /[\r\n]/.test(source[next + line] ?? "");
      if (last && text.length > indent.length) {
        const previous = text.endsWith("\r\n" + indent) ? 2 : 1;
        return {
          marker,
          before: text.slice(-indent.length - previous),
          after: source.slice(end, next),
        };
      }
      return { marker, before: indent, after: source.slice(end, next + line) };
    }
  }
  const punctuation = /[,.;:!?，。！？]/u;
  const opening = /(?:^|[\s(>])[*_~]{1,3}$/.test(text.slice(-4));
  const closing = /^[*_~]{1,3}(?:$|[\s<.,;:!?])/.test(
    source.slice(end, end + 4),
  );
  const tight =
    punctuation.test(right) ||
    (right === " " && punctuation.test(source[end + 1] ?? ""));
  return {
    marker,
    before:
      left === " " && (tight || closing || /[\t\r\n]/.test(right)) ? " " : "",
    after:
      right === " " && (tight || opening || /[ \t\r\n]/.test(left)) ? " " : "",
  };
}

/** Bind only the inserted boundaries by source position. Literal HTML and decoded text never qualify. */
function project(
  node: MarkdownNode,
  positions: Map<number, Boundary>,
  cues: Map<MarkdownNode, SpeechCue>,
  display: boolean,
): number {
  const children = node.children;
  if (!children || protectedNodes.has(node.type)) return 0;
  const kept: MarkdownNode[] = [];
  let found = 0;
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    const start = child.position?.start.offset;
    const cut = start === undefined ? undefined : positions.get(start);
    const next = children[i + 1];
    if (
      cut &&
      child.type === "html" &&
      child.value === "<x>" &&
      next?.type === "html" &&
      next.value === "<x>" &&
      next.position?.start.offset === start! + 3
    ) {
      found++;
      positions.delete(start!);
      i++;
      if (!display) {
        cues.set(child, cut.marker);
        kept.push(child);
      } else {
        // Only edit adjacent text after parsing. Spaces can be meaningful to emphasis or a link.
        const previous = kept.at(-1);
        const following = children[i + 1];
        if (cut.before && previous?.type === "text") {
          // The GFM parser already removed up to three spaces of indentation on the next line.
          const trim = /[\r\n]/.test(cut.before)
            ? cut.before.replace(/[ \t]+$/, "")
            : cut.before;
          if (trim && previous.value?.endsWith(trim))
            previous.value = previous.value.slice(0, -trim.length);
          if (!previous.value) kept.pop();
        }
        if (
          cut.after &&
          following?.type === "text" &&
          following.value?.startsWith(cut.after)
        )
          following.value = following.value.slice(cut.after.length);
      }
      continue;
    }
    const removed = project(child, positions, cues, display);
    found += removed;
    if (
      display &&
      removed &&
      child.type !== "tableCell" &&
      child.children?.every(
        (item) =>
          (item.type === "text" && !item.value?.trim()) ||
          (item.type === "tableCell" && !item.children?.length),
      )
    )
      continue;
    if (!display || child.type !== "text" || child.value) kept.push(child);
  }
  node.children = kept;
  return found;
}

/**
 * Keep raw publication text in storage. Parse the eligible tokens as boundaries, then remove them
 * from the display tree or retain typed nodes for speech. Unrecognized input takes the normal path.
 */
export function speechMarkup<Tree extends MarkdownNode>(
  source: string,
  parse: (markdown: string) => Tree,
  mode: "display" | "speech",
  original?: Tree,
): SpeechMarkup<Tree> {
  // Reuse the host's tree or the discovery parse when every candidate is a protected literal.
  let approved = markers(source, (sample) =>
    sample === source ? (original ??= parse(source)) : parse(sample),
  );
  // An unmatched standalone style can restore a raw HTML block after discovery. Keep that
  // block literal without losing independent cues elsewhere. At most one corrective parse.
  for (let attempt = 0; approved.length && attempt < 2; attempt++) {
    const { markup, missed } = projectMarkers(
      source,
      parse,
      approved,
      mode === "display",
    );
    if (!missed.size) return markup;
    approved = approved.filter((marker) => !missed.has(marker.pair));
  }
  return {
    tree: original ?? parse(source),
    source,
    text: source,
    cues: new Map<MarkdownNode, SpeechCue>(),
  };
}

/** Reject both ends of a pair if the final Markdown tree protects either of them. */
function projectMarkers<Tree extends MarkdownNode>(
  source: string,
  parse: (markdown: string) => Tree,
  approved: readonly Marker[],
  display: boolean,
) {
  const positions = new Map<number, Boundary>();
  let text = "";
  let markdown = "";
  let cursor = 0;
  let visibleCursor = 0;
  for (const marker of approved) {
    text += source.slice(visibleCursor, marker.start);
    const cut = display
      ? separators(text, source, marker)
      : { marker, before: "", after: "" };
    if (cut.before) text = text.slice(0, -cut.before.length);
    markdown += source.slice(cursor, marker.start);
    positions.set(markdown.length, cut);
    markdown += boundary;
    if (marker.ownBlock) markdown += "\n";
    cursor = marker.end;
    visibleCursor = cursor + cut.after.length;
  }
  text += source.slice(visibleCursor);
  markdown += source.slice(cursor);
  const tree = parse(markdown);
  const cues = new Map<MarkdownNode, SpeechCue>();
  project(tree, positions, cues, display);
  const missed = new Set(
    Array.from(positions.values(), ({ marker }) => marker.pair),
  );
  const empty =
    display &&
    tree.children?.every(
      (node) =>
        node.type === "definition" || node.type === "footnoteDefinition",
    );
  return {
    markup: { tree, source: markdown, text: empty ? "" : text, cues },
    missed,
  };
}
