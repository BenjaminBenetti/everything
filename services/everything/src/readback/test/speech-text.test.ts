import assert from "node:assert/strict";
import { test } from "node:test";
import { readbackLimits } from "@everything/conversation-contracts/readback";
import {
  prepareSpeech,
  speechParts,
  speechText,
} from "../model/speech-text.js";

test("only single-star emphasis is optional, including actions in lists, quotes and links", () => {
  const text = [
    "*waves* Hello, **friend**! *looks **up** gently*",
    "",
    "* _really_ and __still here__",
    "* [go *quietly* now](https://example.test/private)",
    "",
    "> ***Bold italics*** and **bold *action* text**.",
    "Hi*waves*there. *smiles*",
  ].join("\n");
  assert.equal(
    speechText(text),
    "Hello, friend! really and still here go now Bold italics and bold text. Hi there.",
  );
  assert.deepEqual(prepareSpeech(text).actions, [
    "waves",
    "looks up gently",
    "quietly",
    "action",
    "waves",
    "smiles",
  ]);
  assert.equal(
    speechText(text, [
      "I wave.",
      "I look up gently.",
      null,
      null,
      "I wave.",
      "I smile.",
    ]),
    "I wave. Hello, friend! I look up gently. really and still here go now Bold italics and bold text. Hi — I wave — there. I smile.",
  );
  assert.equal(speechText("The *really* ambiguous one"), "The ambiguous one");
  assert.equal(
    speechText("The *really* ambiguous one", [null]),
    "The ambiguous one",
  );
});

test("literal stars, products, list markers and Unicode remain readable while inline code stays local", () => {
  const text =
    "2 * 3 * 4 = 24. 2*3*4, x*y*z. \\*literal\\* `a*b*c` and snake_case.\n\n* 你好 🌏\n* voilà!";
  assert.equal(
    speechText(text),
    "2 * 3 * 4 = 24. 2*3*4, x*y*z. *literal* and snake_case. 你好 voilà!",
  );
  assert.equal(
    speechText("Use * once and leave it open."),
    "Use * once and leave it open.",
  );
  assert.equal(
    speechText("x*y + z*a, 2*rate*3 and 2*(x+y)*3. x < y > z"),
    "x*y + z*a, 2*rate*3 and 2*(x+y)*3. x < y > z",
  );
  assert.equal(
    speechText("See *[skip this](https://private.test)* [a \\* label](url)."),
    "See a * label.",
  );
  assert.equal(speechText("Open *a line\nbreak* close"), "Open close");
});

test("speech skips whole emoji without joining words or losing Unicode text and operators", () => {
  const flag = "🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
  const icons = "👋🏽👨‍👩‍👧‍👦👩🏿‍⚕️❤️‍🔥♥️🇯🇵🇦#️⃣*️⃣1️⃣2⃣" + flag;
  const text = "raw #7 * 42 ≠ 0 ↔ 你好，cafe\u0301 क्‍ष";
  assert.equal(speechText(text + icons + "again🙂!"), text + " again!");
  const reply = "[Hello❤️](url) [pause] <soft>世界🌏。</soft> *waves 👋*";
  assert.equal(speechText(reply), "Hello [pause] <soft>世界。</soft>");
  assert.equal(
    speechText(reply, ["I wave."]),
    "Hello [pause] <soft>世界。</soft> I wave.",
  );
  assert.deepEqual(speechParts(icons), []);
  assert.deepEqual(prepareSpeech("*" + icons + "*").actions, []);
  assert.deepEqual(
    speechParts("[pause] <soft>" + icons + "</soft> *nods*"),
    [],
  );
  const full = "a".repeat(readbackLimits.partLength);
  assert.deepEqual(speechParts(full + icons), [full]);
});

test("speak GFM labels without images, code blocks, markup, literal URLs or speech controls", () => {
  const text = [
    "[Visible **label**][ref] ![private alt](/workspace/private.png) [second](/secret)",
    "https://url.test?q=private <https://example.test> www.example.test",
    "~~~ts",
    "internal()",
    "~~~",
    "Hello <b>world</b> &amp; &lt;break time='10s'/&gt; [laughs] `https://ignored.test`",
    "",
    "| A | B |",
    "| - | - |",
    "| C | D |",
    "",
    "[ref]: https://example.test",
  ].join("\n");
  assert.equal(
    speechText(text),
    "Visible label second Hello world & laughs A B C D",
  );
  assert.equal(speechText("*waves* ![x](private.png)\n\n~~~\nsecret\n~~~"), "");
  assert.deepEqual(speechParts("*waves*. *nods* …"), []);
  assert.equal(
    speechText(
      "See ./private/a.png and /workspace/diagram.jpg?token=private here.",
    ),
    "See and here.",
  );
  assert.deepEqual(
    speechParts("*waves* data:image/png;base64,AAAA /private/file.webp"),
    [],
  );
});

test("split the entire maximum length without losing words or splitting surrogate pairs", () => {
  const source = "𐐀".repeat(32000);
  const parts = speechParts(source);
  assert.ok(parts.length > 1 && parts.length <= readbackLimits.parts);
  assert.ok(
    parts.every((part) => Array.from(part).length <= readbackLimits.partLength),
  );
  assert.equal(parts.join(""), source);
  const sentence = "A word. ".repeat(4000);
  assert.equal(speechParts(sentence).join(" "), sentence.trim());
  assert.throws(() => speechParts(source + "x"), {
    code: "READBACK_TEXT",
  });
});

test("only plain action words reach inference, with no destinations, hidden nodes, code, files or directives", () => {
  const text = [
    "*waves 👋 [pause] <soft>to</soft> [you](https://private.test) ![alt](private.jpg) `SECRET`*",
    "*<code>SECRET</code> [laugh] <script>SECRET</script> nods*",
    "*<span data-text='>' hidden>SECRET</span> <span class='hidden'>SECRET</span> smiles*",
    "*smiles <!-- SECRET --> [warmly][label] /workspace/file.pdf file.png*",
    "<span hidden>*SECRET*</span> *🌍* *...* *[pause]*",
    "*https://secret.test* **bold** _really_ \\*literal\\* x*y*z 2*rate*3",
    "",
    "[label]: https://secret.test",
    "",
    "~~~",
    "*SECRET*",
    "~~~",
  ].join("\n");
  assert.deepEqual(prepareSpeech(text).actions, [
    "waves to you",
    "nods",
    "smiles",
    "smiles warmly",
  ]);
});

test("spoken actions pause without breaking an unfinished phrase", () => {
  assert.equal(
    speechText("I think *grins* you know.", ["I grin."]),
    "I think — I grin — you know.",
  );
  assert.equal(
    speechText("Hello *waves* *really* there.", ["I wave", null]),
    "Hello — I wave — there.",
  );
  assert.equal(speechText("Hello *waves*", ["I wave."]), "Hello — I wave.");
  assert.equal(speechText("*waves* Ready?", ["I wave"]), "I wave. Ready?");
  assert.equal(
    speechText("Hello! *waves* Ready?", ["I wave!"]),
    "Hello! I wave! Ready?",
  );
  assert.equal(
    speechText("*sonríe* <soft>¿Listo?</soft>", ["Sonrío"]),
    "Sonrío. <soft>¿Listo?</soft>",
  );
});

test("replacements preserve source punctuation, style pairs, Unicode and gaps without manufacturing cues", () => {
  assert.equal(
    speechText("<slow>*waves*</slow>. [pause] *sonríe*, ¿listo?", [
      "I wave.",
      "Sonrío.",
    ]),
    "<slow>I wave</slow>. [pause] Sonrío, ¿listo?",
  );
  assert.equal(
    speechText("你好*点头*。*微笑*！", ["我点点头。", "我微笑。"]),
    "你好 我点点头。我微笑！",
  );
  assert.equal(
    speechText("*nods* *waves*!", ["I nod.", "I wave."]),
    "I nod. I wave!",
  );
  for (const unsafe of [
    "[pause]",
    "<soft>I wave.</soft>",
    "I *wave*.",
    "I wave. New words.",
  ]) {
    assert.equal(speechText("*waves* Hi *smiles*", [unsafe, "I smile."]), "Hi");
  }
  for (const source of [
    "[pa*waves*use]",
    "\\<so*wave*ft>hi\\</soft>",
    "&#91;pa*waves*use&#93;",
    "&lt;whis*waves*per&gt;",
    "[*waves*] <soft>*[sigh] nods*</soft>",
  ]) {
    const reply = source + " [laugh] Hello";
    const speech = speechText(
      reply,
      prepareSpeech(reply).actions.map(() => "I wave."),
    );
    assert.equal(speech.match(/\[[^\]]*\]/g)?.join(" "), "[laugh]", source);
    assert.doesNotMatch(speech, /<\/?whisper>|<soft>hi/);
  }
});
