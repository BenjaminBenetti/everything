import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MessageMarkdown } from "../../conversation/component/message-markdown.js";
import { notificationPreview } from "../../notification/model/notification-preview.js";

/** Exercise the actual remark, accessibility and URL policies used by both kinds of message. */
function render(text: string, teammate = true) {
  return renderToStaticMarkup(
    createElement(MessageMarkdown, {
      text,
      agentId: teammate ? "a" : undefined,
    }),
  );
}

test("teammate prose hides true cues before line breaks while preserving formatting and user content", () => {
  const text =
    "Wait… [pause] <whisper>Did **you** hear that?</whisper> *leans in* 🌍";
  const expected =
    "Wait… Did <strong>you</strong> hear that? <em>leans in</em> 🌍";
  assert.ok(render(text).includes(expected));
  assert.equal(
    notificationPreview(text),
    "Wait… Did you hear that? leans in 🌍",
  );
  const user = render(text, false);
  assert.match(user, /\[pause\] &lt;whisper&gt;Did/);
  assert.match(user, /&lt;\/whisper&gt; <em>leans in<\/em>/);
  const ownLine = "<whisper>\n**Words**\n</whisper>\nNext.";
  assert.equal(render(ownLine), render("**Words**\nNext."));
  assert.equal(render("<soft>\n\n**Words**\n\n</soft>"), render("**Words**"));
  assert.equal(render("A [pause] [pause]"), render("A"));
  assert.equal(render("A    B  [pause] C\n\nD"), render("A    B  C\n\nD"));
  assert.equal(
    notificationPreview("<soft>\nHello\n</soft>\nWorld"),
    "Hello World",
  );
  assert.equal(
    notificationPreview(
      "<slow>Start [pause] here. " + "more ".repeat(1000) + "</slow>",
    ).startsWith("Start here."),
    true,
  );
  for (const text of ["[pause]", "**[pause]**", "<soft> [pause] </soft>"]) {
    assert.match(render(text), /This reply has no text/);
  }
});

test("literal examples, labels, unsafe markup and original URLs survive next to real cues", () => {
  const literal = [
    "Literal \\[pause] and \\<soft>here\\</soft>.",
    "Inline `[pause] <whisper>here</whisper>`.",
    "File [pause].txt and [pause](https://example.test/notes).",
    "Label [read [pause] <soft>this</soft>](https://example.test).",
    "<Unknown>[not-a-cue]</Unknown> <whisper bad='1'>still here</whisper>.",
    "<slow><soft>misnested</slow></soft>.",
    "<img src=x onerror='x'>",
    "~~~md",
    "<whisper>sample [pause]</whisper>",
    "~~~",
  ].join("\n\n");
  const html = render("Hello [pause] <soft>world.</soft>\n\n" + literal);
  assert.equal(html, render("Hello world.\n\n" + literal, false));
  assert.doesNotMatch(html, /<img |<script|<x>|&lt;x&gt;/);
  assert.match(html, /aria-label="Code block"/);
  assert.match(html, /href="https:\/\/example.test\/notes"/);
  assert.match(html, /\[pause\]\.txt/);
  assert.equal(
    notificationPreview("Try `[pause]` [pause] then \\[pause]."),
    "Try [pause] then [pause].",
  );
});

test("adjacent markers and standalone styles preserve action boundaries, URL targets and paragraph breaks", () => {
  for (const [tagged, plain] of [
    [
      "<slow>\n**Goodnight.** [chuckle] [Map](#map).\n</slow>\n\nExamples.",
      "**Goodnight.** [Map](#map).\n\nExamples.",
    ],
    ["  <slow>\n  <soft>\nGoodnight!\n  </soft>\n  </slow>", "Goodnight!"],
    [
      "<soft>Visit https://example.test/path</soft>",
      "Visit https://example.test/path",
    ],
    [
      "<soft>\n| A | B |\n| --- | --- |\n| X | [chuckle] Y |\n</soft>",
      "| A | B |\n| --- | --- |\n| X | Y |",
    ],
    [
      "<slow>\n<soft>\n    [pause] LOCAL_CODE\n</soft>\n</slow>",
      "    [pause] LOCAL_CODE",
    ],
    ["* [pause] **Bold** and *[sigh] smiles*", "* **Bold** and *smiles*"],
    ["[pause] [pause] One [pause][pause] two [pause] !", "One two!"],
  ] as const) {
    assert.equal(render(tagged), render(plain, false), tagged);
  }
});

test("removing markers cannot create an image, link, emphasis, raw HTML or change a real destination", () => {
  const html = render(
    "![pause][word](ok) [x]<soft></soft>(untrusted) <[pause]script> *[pause]*. <x><x>",
  );
  assert.equal(html.match(/<a /g)?.length, 1);
  assert.match(html, /href="ok"/);
  assert.doesNotMatch(html, /<img |<script|<strong>|<em>/);
  assert.match(html, /\[x\]\(untrusted\)/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /&lt;x&gt;&lt;x&gt;/);
  assert.doesNotMatch(html, /\[pause\]|soft/);
});
