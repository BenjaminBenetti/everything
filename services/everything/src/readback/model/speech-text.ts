import type { Nodes } from "mdast";
import { messageTextMaxLength } from "@everything/conversation-contracts";
import {
  readbackLimits,
  speechMarkup,
  type SpeechCue,
} from "@everything/conversation-contracts/readback";
import { ReadbackTextError } from "../error/readback-errors.js";
import { parseMarkdown } from "./teammate-text.js";

/** A spoken Unicode code point or one indivisible, source-verified directive. */
type Unit = string | SpeechCue;
const word = /[\p{L}\p{N}]/u;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const emoji =
  /\p{Emoji_Presentation}|\p{Extended_Pictographic}[\uFE0F\u200D]|[#*\d]\uFE0F?\u20E3/u;

// ===========================================
// Markdown extraction
// ===========================================

/** GFM can parse the middle operand in 2*3*4 or x*y*z as emphasis. Keep the operators too. */
function product(source: string, start: number, end: number): boolean {
  const before = source[start - 1] ?? "";
  const after = source[end] ?? "";
  if (!/[\p{L}\p{N})]/u.test(before) || !/[\p{L}\p{N}(]/u.test(after))
    return false;
  const operand = source.slice(start + 1, end - 1);
  // Never copy a nested Markdown destination, tag or escape from the source.
  return (
    /^[\p{L}\p{N}. ()+*/^%−-]+$/u.test(operand) &&
    (Array.from(operand).length === 1 ||
      /[\d+*/^%−-]/.test(before + operand + after))
  );
}

/** Merge ordinary nodes before neutralizing decoded, escaped or reassembled markup. */
function plain(text: string): string {
  return (
    text
      .replace(/<\/?[a-z][^<>]*>/gi, " ")
      // A second decode downstream must not revive a double-encoded tag or bracket.
      .replace(
        /&(?:amp;)*(?:lt|gt|lbrack|rbrack|lsqb|rsqb|#0*(?:38|60|62|91|93)|#x0*(?:26|3c|3e|5b|5d));/gi,
        " ",
      )
      .replace(
        /\b(?:[a-z][\w+.-]{0,31}:\/\/|www\.|data:image\/)[^\s<>]+/gi,
        " ",
      )
      .replace(
        /(^|\s)[^\s/\\]*[/\\][^\s]*\.(?:avif|bmp|gif|heic|jpe?g|png|svg|webp)(?:[?#][^\s]*)?(?=$|[\s,.;!?])/gi,
        " ",
      )
      .replace(
        /<(?=[^\s\d])|[[\]\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
        " ",
      )
      .replace(/\s+/g, " ")
  );
}

/** Never infer directives from rendered strings. Only recognized nodes can add a typed cue. */
function extract(markdown: string, skipActions: boolean): Unit[] {
  const { tree, source, cues } = speechMarkup(
    markdown,
    parseMarkdown,
    "speech",
  );
  const units: Unit[] = [];
  let buffer = "";
  const flush = () => {
    // Remove whole emoji after recognizing cues. A gap separates words and ordinary text still
    // counts by code point, including letters joined by a non-emoji zero-width joiner.
    for (const { segment } of graphemes.segment(plain(buffer))) {
      if (emoji.test(segment)) units.push(" ");
      else for (const character of segment) units.push(character);
    }
    buffer = "";
  };

  function read(node: Nodes): void {
    const cue = cues.get(node);
    if (cue) {
      flush();
      units.push(cue);
      return;
    }
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    switch (node.type) {
      case "text":
        buffer += node.value;
        return;
      case "inlineCode":
      case "break":
      case "thematicBreak":
      case "image":
      case "imageReference":
      case "code":
        buffer += " ";
        return;
      case "html":
      case "yaml":
      case "definition":
      case "footnoteReference":
      case "footnoteDefinition":
        return;
      case "link":
        // Autolinks, including GFM literals, would just spell out the address.
        if (start === undefined || source[start] !== "[") {
          buffer += " ";
          return;
        }
        break;
      case "emphasis":
        if (start !== undefined && end !== undefined && source[start] === "*") {
          if (
            node.children.length === 1 &&
            node.children[0]?.type === "text" &&
            product(source, start, end)
          ) {
            buffer += source.slice(start, end);
            return;
          }
          // Combined bold italics stay audible. Skipping an action skips every cue inside it.
          const bold =
            node.children.length === 1 &&
            node.children[0]?.type === "strong" &&
            source.startsWith("***", start) &&
            source.slice(end - 3, end) === "***";
          if (skipActions && !bold) {
            buffer += " ";
            return;
          }
        }
        break;
      case "root":
      case "blockquote":
      case "list":
      case "listItem":
      case "table":
      case "tableRow":
        for (const child of node.children) {
          read(child);
          buffer += " ";
        }
        return;
    }
    if ("children" in node) node.children.forEach(read);
  }
  read(tree);
  flush();
  return units;
}

/** Suppress empty or clipped styles, and never treat cue names or punctuation as spoken words. */
function audible(units: Unit[]): Unit[] {
  const opening = new Map<number, number>();
  const paired = new Set<number>();
  let spoken = 0;
  for (const unit of units) {
    if (typeof unit === "string") {
      if (word.test(unit)) spoken++;
    } else if (unit.kind === "open") opening.set(unit.pair, spoken);
    else if (
      unit.kind === "close" &&
      (opening.get(unit.pair) ?? spoken) < spoken
    )
      paired.add(unit.pair);
  }
  if (!spoken) return [];

  const result: Unit[] = [];
  let space = false;
  for (const unit of units) {
    if (
      typeof unit !== "string" &&
      unit.kind !== "inline" &&
      !paired.has(unit.pair)
    )
      continue;
    if (unit === " ") {
      space = true;
      continue;
    }
    const previous = result.at(-1);
    if (
      space &&
      previous &&
      (typeof previous === "string" || previous.kind !== "open") &&
      (typeof unit === "string"
        ? !/[,.;!?:…、，。！？；：\p{Pe}\p{Pf}]/u.test(unit)
        : unit.kind !== "close")
    )
      result.push(" ");
    result.push(unit);
    space = false;
  }
  return result;
}

function reading(source: string, skipActions: boolean): Unit[] {
  if (
    source.length > 2 * messageTextMaxLength ||
    Array.from(source).length > messageTextMaxLength
  )
    throw new ReadbackTextError();
  try {
    return audible(extract(source, skipActions));
  } catch {
    // Never echo an exception from a parser handling private chat content.
    throw new ReadbackTextError();
  }
}

function render(unit: Unit): string {
  return typeof unit === "string" ? unit : unit.text;
}

/** The complete reading, including only the user's chosen actions and verified Grok cues. */
export function speechText(source: string, skipActions: boolean): string {
  return reading(source, skipActions).map(render).join("");
}

// ===========================================
// Independent provider requests
// ===========================================

/** Reserve both delimiters at the opening, so any later split can close every pending style. */
function cost(unit: Unit): number {
  if (typeof unit === "string") return 1;
  if (unit.kind === "inline") return unit.text.length;
  return unit.kind === "open" ? 2 * unit.text.length + 1 : 0;
}

/** Prefer a sentence or word boundary. Keep at least one spoken character for any trailing cues. */
function boundary(
  units: Unit[],
  start: number,
  used: number,
  lastWord: number,
): number {
  let sentence = start;
  let space = start;
  let end = start;
  let heard = false;
  let last: Unit | undefined;
  for (let index = start; index < units.length; index++) {
    const unit = units[index]!;
    used += cost(unit);
    if (used > readbackLimits.partLength) break;
    // Keep the punctuation and any closing tags together. Their cost was already reserved.
    if (typeof unit === "string" || unit.kind !== "close") last = unit;
    if (typeof unit === "string" && word.test(unit)) heard = true;
    if (heard && index === units.length - 1) return units.length;
    if (
      !heard ||
      index >= lastWord ||
      unit === " " ||
      (typeof unit !== "string" && unit.kind === "open")
    )
      continue;
    end = index + 1;
    if (used < readbackLimits.partLength / 2) continue;
    if (units[end] === " ") space = end;
    if (
      typeof last === "string" &&
      (/[。！？]/.test(last) || (space === end && /[.!?]/.test(last)))
    )
      sentence = end;
  }
  if (end === start) throw new ReadbackTextError();
  return sentence > start ? sentence : space > start ? space : end;
}

/** Reopen styles on the next request without splitting a cue, losing words or billing a silent part. */
export function speechParts(source: string, skipActions: boolean): string[] {
  const units = reading(source, skipActions);
  const lastWord = units.findLastIndex(
    (unit) => typeof unit === "string" && word.test(unit),
  );
  const parts: string[] = [];
  const styles: SpeechCue[] = [];
  for (let start = 0; start < units.length;) {
    const used = styles.reduce((sum, style) => sum + cost(style), 0);
    const end = boundary(units, start, used, lastWord);
    const part: Unit[] = [...styles];
    for (let index = start; index < end; index++) {
      const unit = units[index]!;
      if (typeof unit !== "string") {
        if (unit.kind === "open") styles.push(unit);
        if (unit.kind === "close") styles.pop();
      }
      part.push(unit);
    }
    for (let i = styles.length - 1; i >= 0; i--) {
      const style = styles[i]!;
      part.push({ ...style, kind: "close", text: "</" + style.name + ">" });
    }
    // A split can leave a pause just inside a style whose words are all in the other part.
    // Keep the cue with speech and drop the empty style on this request only.
    const clipped = start !== 0 || end !== units.length;
    parts.push((clipped ? audible(part) : part).map(render).join(""));
    if (parts.length > readbackLimits.parts) throw new ReadbackTextError();
    start = end;
    if (units[start] === " ") start++;
  }
  return parts;
}
