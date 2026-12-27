import assert from "node:assert/strict";
import { test } from "node:test";
import {
  readbackLimits,
  speechCues,
} from "@everything/conversation-contracts/readback";
import { ConversationSearchService } from "../../conversation/service/conversation-search-service.js";
import { sendMessageTool } from "../../runtime/tool/send-message-tool.js";
import { ModelUpdateSummarizer } from "../../update/adapter/model-update-summarizer.js";
import { representUpdate } from "../../update/presenter/update-presenter.js";
import { speechParts, speechText } from "../model/speech-text.js";
import { visibleReply } from "../model/teammate-text.js";

test("the verified vocabulary is exact and case sensitive in display and speech", () => {
  assert.equal(
    speechCues.inline.join(" "),
    "pause long-pause hum-tune laugh chuckle giggle cry tsk tongue-click lip-smack breath inhale exhale sigh",
  );
  assert.equal(
    speechCues.paired.join(" "),
    "soft whisper loud build-intensity decrease-intensity higher-pitch lower-pitch slow fast sing-song singing emphasis",
  );
  for (const name of speechCues.inline) {
    const tagged = "Wait… [" + name + "] Ready?";
    assert.equal(visibleReply(tagged), "Wait… Ready?");
    assert.equal(speechText(tagged, true), tagged);
    assert.deepEqual(speechParts("[" + name + "]", true), []);
  }
  for (const name of speechCues.paired) {
    const tagged = "<" + name + ">Words 🌍</" + name + ">";
    assert.equal(visibleReply(tagged), "Words 🌍");
    assert.equal(
      speechText(tagged, true),
      "<" + name + ">Words</" + name + ">",
    );
  }
});

test("actions dominate their cues, clipped styles are dropped and complete nested styles survive", () => {
  const reply =
    "Wait… [pause] <whisper>Did you hear that?</whisper> *leans in*";
  assert.equal(visibleReply(reply), "Wait… Did you hear that? *leans in*");
  assert.equal(
    speechText(reply, true),
    "Wait… [pause] <whisper>Did you hear that?</whisper>",
  );
  assert.equal(
    speechText(reply, false),
    "Wait… [pause] <whisper>Did you hear that?</whisper> leans in",
  );
  const nested = "<slow><soft>**Goodnight.** *[sigh] leans in*</soft></slow>";
  assert.equal(
    speechText(nested, true),
    "<slow><soft>Goodnight.</soft></slow>",
  );
  assert.equal(
    speechText(nested, false),
    "<slow><soft>Goodnight. [sigh] leans in</soft></slow>",
  );
  assert.equal(
    speechText("<slow>*<soft>hidden*</soft> outside</slow>", true),
    "<slow>outside</slow>",
  );
  assert.equal(
    speechText("<soft>hello *leans</soft>* later", true),
    "hello later",
  );
  assert.equal(
    speechText("Hello <soft>*waves*</soft> there", true),
    "Hello there",
  );
  for (const text of [
    "[pause] [chuckle]",
    "<slow><soft>… [pause]</soft></slow>",
    "[sigh] *waves*",
    "*<slow>[pause]waves</slow>*",
    "<whisper>![x](secret.png)</whisper>",
    "[pause] `LOCAL_CODE`",
  ]) {
    assert.deepEqual(speechParts(text, true), []);
  }
});

test("standalone styles do not swallow Markdown, fenced code or following paragraphs", () => {
  const text = [
    "<whisper>",
    "**Olá** [pause] [friend](https://example.test/private).",
    "*waves*",
    "~~~html",
    "<soft>[laugh] LOCAL_CODE</soft>",
    "~~~",
    "</whisper>",
    "",
    "Next 🌟.",
  ].join("\n");
  const visible = visibleReply(text);
  assert.match(
    visible,
    /\*\*Olá\*\* \[friend\]\(https:\/\/example\.test\/private\)\./,
  );
  assert.match(visible, /<soft>\[laugh\] LOCAL_CODE<\/soft>/);
  assert.doesNotMatch(visible, /whisper|pause/);
  assert.equal(
    speechText(text, true),
    "<whisper>Olá [pause] friend.</whisper> Next.",
  );
});

test("indented code, link definitions and malformed HTML blocks never donate speech or suppress other cues", () => {
  const hidden = "<whisper>\n[cry] SECRET\n</soft>";
  const mixed = "Wait [pause] here.\n\n" + hidden;
  assert.equal(visibleReply(mixed), "Wait here.\n\n" + hidden);
  assert.equal(speechText(mixed, true), "Wait [pause] here.");
  const code = "    [cry] LOCAL_CODE";
  const wrapped = "<slow>\n<soft>\n" + code + "\n</soft>\n</slow>";
  assert.equal(visibleReply(wrapped), code);
  assert.deepEqual(speechParts(wrapped, true), []);
  assert.equal(visibleReply("[pause]\n[id]: SECRET"), "");
  assert.deepEqual(speechParts("[pause] [sigh]\n[id]: SECRET", true), []);
  const label = "<soft>\nRead [this][id].\n\n[id]: SECRET\n</soft>";
  assert.equal(speechText(label, true), "<soft>Read this.</soft>");
});

test("spacing survives runs of controls, inline action edges, standalone tags and adjacent links", () => {
  for (const [source, visible] of [
    ["[pause] [sigh] One [pause][pause] two [pause] !", "One two!"],
    [
      "Still [pause] **bold** *[sigh] smiles* [pause] now.",
      "Still **bold** *smiles* now.",
    ],
    ["One <slow> two</slow> <soft>three </soft> four", "One two three four"],
    ["A  [pause] B   C\nD", "A  B   C\nD"],
    ["  <slow>\n  <soft>\nGoodnight!\n  </soft>\n  </slow>", "Goodnight!"],
    [
      "<whisper>\r\nGoodnight!\r\n</whisper>\r\n\r\nBye.",
      "Goodnight!\r\n\r\nBye.",
    ],
    ["See [pause]https://example.test/path", "See https://example.test/path"],
  ] as const) {
    assert.equal(visibleReply(source), visible, source);
  }
  const url = "<soft>Read https://example.test/private</soft>";
  assert.equal(visibleReply(url), "Read https://example.test/private");
  assert.equal(speechText(url, true), "<soft>Read</soft>");
});

test("GFM-protected examples, filenames, escapes, unsupported tags and unbalanced styles stay literal", () => {
  for (const literal of [
    "`[pause] <soft>LOCAL_CODE</soft>`",
    "~~~md\n[pause] <soft>LOCAL_CODE</soft>\n~~~",
    "    [pause] <soft>LOCAL_CODE</soft>",
    "[pause](https://example.test/[laugh])",
    '![pause](<local.png> "<soft>title</soft>")',
    "[a [pause] <soft>label</soft>](hidden)",
    "[pause][id]\n\n[id]: https://example.test",
    "[pause]\n\n[pause]: private",
    "![pause][id]\n\n[id]: hidden.png",
    "folder/[pause].md [pause].png test[pause].txt [pause]-notes.md",
    "Open “chapter[pause].txt” and 'file[sigh].md'.",
    "\\[pause] and \\<whisper>words\\</whisper>",
    "[pause\\] [Pause] [pauses] [long pause] [[pause]]",
    "&#91;pause&#93; &lt;soft&gt;words&lt;/soft&gt;",
    "<Soft>ordinary</Soft> <whisper speed='1'>ordinary</whisper>",
    "<unknown>ordinary</unknown> <slow/> <slow >ordinary</slow >",
    "<slow><soft>crossed</slow></soft>",
    "<soft>unclosed and </whisper> or </slow>",
    "<slow><soft>unclosed</soft>",
    "<!-- [pause] <soft>SECRET</soft> -->",
    "<div>\n[breath] <whisper>SECRET</whisper>\n</div>",
    "<img alt='[pause]' src='hidden.png'>",
    "<x><x> literal boundaries",
  ]) {
    assert.equal(visibleReply(literal), literal, literal);
    assert.doesNotMatch(
      speechText(literal, true),
      /\[|\]|<\/?[a-z-]+>|LOCAL_CODE|SECRET/i,
      literal,
    );
  }
});

test("decoding, dropping nodes and joining labels can never manufacture a provider control", () => {
  assert.equal(
    speechText(
      "A &amp; B &amp;#x05b;pause&amp;#93; &amp;lt;soft&amp;gt; end",
      true,
    ),
    "A & B pause soft end",
  );
  for (const source of [
    "[pa**us**e] [pa*action*use] [pau<!-- -->se]",
    "[pa🙂use] <whis👋per>words</whisper>",
    "&#x5b;pause&#93; &lbrack;pause&rbrack; \\[pause\\]",
    "&lt;whi**sper**&gt;Hi&lt;/whisper&gt;",
    "&lt;[soft](private)&gt;Hello&lt;/**soft**&gt;",
    "\\<so*wave*ft>hello\\</soft>",
    "<x><x> [pa[use](u)]",
    "[pa\u200fuse] <s\u0007oft>words</soft>",
    "\\[pause] [pause](url) [[pause]](hidden) ![pause](private.png)",
  ]) {
    const text = speechText("Hi " + source + " [laugh] done", true);
    assert.equal(
      text.match(/\[[^\]]*\]|<\/?[A-Za-z-]+>/g)?.join(" "),
      "[laugh]",
      source,
    );
    assert.doesNotMatch(text, /hidden|private/);
  }
});

test("each long part closes and reopens its own nested styles, counts code points and contains speech", () => {
  const start = "<build-intensity><slow><soft>";
  const end = "</soft></slow></build-intensity>";
  const body =
    "𐐀".repeat(1450) + " [pause] " + "世界".repeat(14500) + " [long-pause]";
  const source = start + body + end;
  const parts = speechParts(source, true);
  assert.ok(parts.length > 10 && parts.length <= readbackLimits.parts);
  for (const part of parts) {
    assert.ok(Array.from(part).length <= readbackLimits.partLength);
    assert.ok(part.startsWith(start) && part.endsWith(end));
    assert.match(part, /𐐀|世界|世|界/);
    assert.equal(speechText(part, true), part);
  }
  assert.equal(
    parts
      .map((p) => p.slice(start.length, -end.length))
      .join("")
      .replaceAll(" ", ""),
    body.replaceAll(" ", ""),
  );
  for (const size of [1488, 1493, 1498, 1499, 1500, 1501, 2999, 3000]) {
    const source = "a".repeat(size) + " [pause]";
    const parts = speechParts(source, true);
    assert.equal(parts.join(""), source);
    assert.ok(
      parts.every(
        (p) => p.length <= readbackLimits.partLength && p.includes("a"),
      ),
    );
  }
});

test("a split after sentence punctuation takes the closing tags and leaves no empty style on the next part", () => {
  for (const mark of ["。", "！", "？", ".", "!", "?"]) {
    const first = "<slow><soft>" + "字".repeat(960) + mark + "</soft></slow>";
    const second = "[pause] " + "界".repeat(1100);
    assert.deepEqual(speechParts(first + " " + second, true), [first, second]);
  }
  const first = "字".repeat(960) + "。";
  const second = "界".repeat(1100);
  assert.deepEqual(
    speechParts("<soft>" + first + " [pause]</soft> " + second, true),
    ["<soft>" + first + "</soft>", "[pause] " + second],
  );
});

test("public delivery rejects cue-only messages, keeps raw Markdown once and leaves private messages alone", async () => {
  const delivered: string[] = [];
  const publish = async (text: string) => {
    delivered.push(text);
  };
  for (const destination of ["user", "channel"] as const) {
    const tool = sendMessageTool(publish, destination);
    await assert.rejects(
      tool.execute(
        "test",
        { text: "[pause] <soft>  </soft>" },
        undefined,
        undefined,
        undefined as never,
      ),
      { code: "MESSAGE_EMPTY" },
    );
    await tool.execute(
      "test",
      { text: "[pause] **Hi**" },
      undefined,
      undefined,
      undefined as never,
    );
  }
  await sendMessageTool(publish, "parent").execute(
    "test",
    { text: "[pause]" },
    undefined,
    undefined,
    undefined as never,
  );
  assert.deepEqual(delivered, ["[pause] **Hi**", "[pause] **Hi**", "[pause]"]);
});

test("updates and search clean teammate prose before truncation while historical user text stays exact", async () => {
  const text =
    "<whisper>Here [pause] is " + "the answer. ".repeat(200) + "</whisper>";
  const source = {
    id: "item",
    role: "assistant" as const,
    createdAt: "",
    attachments: [],
    text,
  };
  const update = {
    id: "update",
    ownerId: "owner",
    agentId: "agent",
    messageId: source.id,
    createdAt: "",
    kind: "message" as const,
    summaryStatus: "ready" as const,
    summary: "<soft>Done.</soft>",
    sourceText: text,
    readAt: null,
    summaryStartedAt: null,
  };
  assert.equal(representUpdate(update, 0, true).summary, "Done.");
  const preview = representUpdate(update, 0, false).summary;
  assert.match(preview, /^Here is the answer/);
  assert.doesNotMatch(preview, /whisper|pause/);
  const user = "[pause] <soft>my own words</soft>";
  const service = new ConversationSearchService({
    search: async () => ({ messages: [source], nextCursor: null }),
    neighbors: async () => ({
      before: { ...source, role: "user", text: user },
      after: { ...source, text: "<slow>Done</slow> `[pause]`" },
    }),
  });
  const result = await service.search(
    { ownerId: "owner", agentId: "agent" },
    { query: "answer" },
  );
  const hit = result.matches[0]!;
  assert.equal(hit.before!.excerpt, user);
  assert.doesNotMatch(hit.message.excerpt, /whisper|pause/);
  assert.equal(hit.after!.excerpt, "Done `[pause]`");
  assert.equal(source.text, text);
});

test("historical cue-only updates do not start summary inference or leave a blank preview", async () => {
  const update = {
    id: "update",
    ownerId: "owner",
    createdAt: "",
    kind: "message" as const,
    text: "<soft>[pause]</soft>",
    inference: {
      provider: "chatgpt" as const,
      model: "synthetic",
      effort: "off" as const,
    },
  };
  const summaries = new ModelUpdateSummarizer({
    async create() {
      return assert.fail("An empty update must not open a model");
    },
  });
  await assert.rejects(
    summaries.summarize(update, new AbortController().signal),
    /No visible message/,
  );
  const preview = representUpdate(
    {
      ...update,
      agentId: "teammate",
      messageId: "message",
      sourceText: update.text,
      summary: null,
      summaryStartedAt: null,
      summaryStatus: "failed",
      readAt: null,
    },
    0,
    true,
  );
  assert.equal(preview.summary, "This reply has no text.");
});
