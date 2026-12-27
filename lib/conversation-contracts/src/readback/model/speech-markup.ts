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
function prose(node: MarkdownNode, source: string, allowed: Uint8Array): void {
  if (protectedNodes.has(node.type)) return;
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start !== undefined && end !== undefined) {
    if (node.type === "text") allowed.fill(1, start, end);
    if (
      node.type === "html" &&
      node.value === source.slice(start, end) &&
      /^<\/?[a-z-]+>$/.test(node.value)
    )
      allowed.fill(2, start, end);
  }
  if (node.children)
    for (const child of node.children) prose(child, source, allowed);
}

/** Backslash escapes apply to source characters, before Markdown decodes escapes and entities. */
function escaped(source: string, start: number): boolean {
  let index = start;
  while (source[index - 1] === "\\") index--;
  return (start - index) % 2 === 1;
}

/** Protect bare paths and filenames, which can contain literal square brackets outside links. */
function filenames(source: string): Uint8Array {
  const result = new Uint8Array(source.length);
  for (const match of source.matchAll(/[^\s<>()]+/gu)) {
    const word = match[0];
    if (
      word.includes("[") &&
      (word.includes("/") ||
        word.includes("@") ||
        /\.[\p{L}\p{N}_-]{1,24}(?:[?#].*)?[,.;:!]?$/u.test(word))
    )
      result.fill(1, match.index, match.index + word.length);
  }
  return result;
}

/** Commit a run of nested styles only when the entire stack closes in order. */
function markers<Tree extends MarkdownNode>(
  source: string,
  parse: (markdown: string) => Tree,
  original?: Tree,
): Marker[] {
  const matches = Array.from(source.matchAll(token));
  if (!matches.length) return [];
  // A standalone custom tag can start an HTML block. During discovery break only a candidate
  // at a line end, keeping offsets unchanged. Code and link nodes still protect their contents.
  const probe = source.split("");
  for (const match of matches) {
    if (!match[3]) continue;
    let next = match.index + match[0].length;
    while (source[next] === " " || source[next] === "\t") next++;
    if (
      next === source.length ||
      source[next] === "\r" ||
      source[next] === "\n"
    )
      probe[match.index] = ";";
  }
  const sample = probe.join("");
  const allowed = new Uint8Array(source.length);
  prose(
    sample === source && original ? original : parse(sample),
    sample,
    allowed,
  );
  const files = filenames(source);
  const result: Marker[] = [];
  const stack: Marker[] = [];
  const pending: Marker[] = [];
  for (const match of matches) {
    const text = match[0];
    const start = match.index;
    const end = start + text.length;
    const inline = match[1];
    const name = inline ?? match[3]!;
    if (!allowed[start] || !allowed[end - 1] || escaped(source, start))
      continue;
    if (inline) {
      if (
        allowed[start] !== 1 ||
        files[start] ||
        source[end] === "(" ||
        source[start - 1] === "[" ||
        source[end] === "]"
      )
        continue;
      result.push({ start, end, text, name, kind: "inline", pair: start });
    } else if (source[start - 1] !== "<" && source[end] !== ">") {
      if (match[2]) {
        const opening = stack.pop();
        if (opening?.name !== name) {
          stack.length = 0;
          pending.length = 0;
          continue;
        }
        pending.push({
          start,
          end,
          text,
          name,
          kind: "close",
          pair: opening.start,
        });
        if (!stack.length) {
          result.push(...pending);
          pending.length = 0;
        }
      } else {
        const opening: Marker = {
          start,
          end,
          text,
          name,
          kind: "open",
          pair: start,
        };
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

/** Drop a cue-only line or the redundant separator around an inline cue. Keep other whitespace. */
function separators(source: string, marker: Marker): [number, number] {
  let { start, end } = marker;
  const left = source[start - 1] ?? "\n";
  const right = source[end] ?? "\n";
  if (/[\r\n]/.test(left) && /[\r\n]/.test(right)) {
    if (end < source.length) end += source.startsWith("\r\n", end) ? 2 : 1;
    else if (start) start -= source.slice(start - 2, start) === "\r\n" ? 2 : 1;
  }
  if (marker.kind === "inline") {
    if (/[\t\r\n]/.test(left) && right === " ") end++;
    else if (left === " " && /[ \t\r\n,.;:!?，。！？]/u.test(right)) start--;
  }
  return [start, end];
}

interface Boundary {
  readonly marker: Marker;
  readonly before: string;
  readonly after: string;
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
      i++;
      if (!display) {
        cues.set(child, cut.marker);
        kept.push(child);
      } else {
        // Only edit adjacent text after parsing. Spaces can be meaningful to emphasis or a link.
        const previous = kept.at(-1);
        const following = children[i + 1];
        if (
          cut.before &&
          previous?.type === "text" &&
          previous.value?.endsWith(cut.before)
        )
          previous.value = previous.value.slice(0, -cut.before.length);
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
        (item) => item.type === "text" && !item.value?.trim(),
      )
    )
      continue;
    kept.push(child);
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
  const unchanged = () => ({
    tree: original ?? parse(source),
    source,
    text: source,
    cues: new Map<MarkdownNode, SpeechCue>(),
  });
  const approved = markers(source, parse, original);
  if (!approved.length) return unchanged();
  const positions = new Map<number, Boundary>();
  let text = "";
  let markdown = "";
  let cursor = 0;
  let visibleCursor = 0;
  const display = mode === "display";
  for (const marker of approved) {
    const [start, end] = display
      ? separators(source, marker)
      : [marker.start, marker.end];
    text += source.slice(visibleCursor, start);
    markdown += source.slice(cursor, marker.start);
    positions.set(markdown.length, {
      marker,
      before: source.slice(start, marker.start),
      after: source.slice(marker.end, end),
    });
    markdown += boundary;
    cursor = marker.end;
    visibleCursor = end;
  }
  text += source.slice(visibleCursor);
  markdown += source.slice(cursor);
  const tree = parse(markdown);
  const cues = new Map<MarkdownNode, SpeechCue>();
  if (project(tree, positions, cues, display) !== approved.length)
    return unchanged();
  return {
    tree,
    source: markdown,
    text: display && !tree.children?.length ? "" : text,
    cues,
  };
}
