import type { Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import {
  hasSpeechCue,
  speechMarkup,
} from "@everything/conversation-contracts/readback";

/** Preserve the GFM tree. Never feed stripped text through another Markdown or HTML pass. */
export function teammateMarkdown(source: string, original?: Root): Root {
  const parse = (text: string) =>
    fromMarkdown(text, {
      extensions: [gfm()],
      mdastExtensions: [gfmFromMarkdown()],
    });
  if (!hasSpeechCue(source)) return original ?? parse(source);
  const { tree, text } = speechMarkup(source, parse, "display", original);
  if (!text.trim()) return parse("This reply has no text.");
  return tree;
}

/** Before line breaks and image rows, drop only approved markers in a teammate's publication. */
export function remarkSpeechCues() {
  return (tree: Root, file: { value: unknown }) =>
    teammateMarkdown(String(file.value), tree);
}
