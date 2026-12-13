/** An unfinished shortcode ending exactly at the caret, in UTF-16 offsets. */
export interface EmojiToken {
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

/**
 * Ignore indented code, fenced blocks (including backticks inside a fence), and inline code.
 * Only scan delimiters when the text immediately before the caret looks like a shortcode.
 */
function inCode(before: string): boolean {
  if (/^(?: {4}|\t)/.test(before.slice(before.lastIndexOf("\n") + 1)))
    return true;
  let fence = "";
  let inline = "";
  const delimiters = /^ {0,3}(`{3,}|~{3,})(.*)|\\.|`+/gm;
  for (const [run, marker, info] of before.matchAll(delimiters)) {
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && !info?.trim()) fence = "";
      inline = "";
    } else if (!fence && run.startsWith("`") && (!inline || inline === run)) {
      inline = inline ? "" : run;
    }
  }
  return !!fence || !!inline;
}

/** A new word, opening punctuation or a preceding Unicode emoji may introduce a shortcode. */
const boundary =
  /[\s([{"'“‘\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\uFE0F\u20E3\u{E007F}]$/u;

/**
 * Find just the token being edited, leaving all text after the caret alone. The longest
 * catalog name fits within the bounded lookback.
 */
export function emojiToken(draft: string, caret: number): EmojiToken | null {
  const match = /:([a-zA-Z0-9_+-]+)$/.exec(
    draft.slice(Math.max(0, caret - 64), caret),
  );
  if (!match) return null;
  const start = caret - match[0].length;
  const before = draft.slice(0, start);
  if (before && !boundary.test(before)) return null;
  const word = before.slice(before.search(/\s\S*$/) + 1);
  if (/(?:\/\/|www\.|mailto:|\]\()/i.test(word) || inCode(before)) return null;
  return { start, end: caret, query: match[1]! };
}
