import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import {
  hasSpeechCue,
  speechMarkup,
} from "@everything/conversation-contracts/readback";

/** Use the same Markdown dialect for extracting speech and preparing plain excerpts. */
export function parseMarkdown(source: string) {
  return fromMarkdown(source, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
}

/** Project a full reply before excerpts or updates cut through a paired cue or a protected literal. */
export function visibleReply(source: string): string {
  if (!hasSpeechCue(source)) return source;
  try {
    return speechMarkup(source, parseMarkdown, "display").text;
  } catch {
    // A parser limitation must not interrupt delivery or hide the owner's history.
    return source;
  }
}
