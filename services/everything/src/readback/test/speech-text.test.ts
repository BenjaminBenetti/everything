import assert from "node:assert/strict";
import { test } from "node:test";
import { readbackLimits } from "@everything/conversation-contracts/readback";
import { speechParts, speechText } from "../model/speech-text.js";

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
    speechText(text, true),
    "Hello, friend! really and still here go now Bold italics and bold text. Hi there.",
  );
  assert.equal(
    speechText(text, false),
    "waves Hello, friend! looks up gently really and still here go quietly now Bold italics and bold action text. Hiwavesthere. smiles",
  );
  assert.equal(
    speechText("The *really* ambiguous one", true),
    "The ambiguous one",
  );
  assert.equal(
    speechText("The *really* ambiguous one", false),
    "The really ambiguous one",
  );
});

test("literal stars, products, list markers and Unicode remain readable while inline code stays local", () => {
  const text =
    "2 * 3 * 4 = 24. 2*3*4, x*y*z. \\*literal\\* `a*b*c` and snake_case.\n\n* 你好 🌏\n* voilà!";
  assert.equal(
    speechText(text, true),
    "2 * 3 * 4 = 24. 2*3*4, x*y*z. *literal* and snake_case. 你好 voilà!",
  );
  assert.equal(
    speechText("Use * once and leave it open.", true),
    "Use * once and leave it open.",
  );
  assert.equal(
    speechText("x*y + z*a, 2*rate*3 and 2*(x+y)*3. x < y > z", true),
    "x*y + z*a, 2*rate*3 and 2*(x+y)*3. x < y > z",
  );
  assert.equal(
    speechText(
      "See *[skip this](https://private.test)* [a \\* label](url).",
      true,
    ),
    "See a * label.",
  );
  assert.equal(speechText("Open *a line\nbreak* close", true), "Open close");
});

test("speech skips whole emoji without joining words or losing Unicode text and operators", () => {
  const flag = "🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}";
  const icons = "👋🏽👨‍👩‍👧‍👦👩🏿‍⚕️❤️‍🔥♥️🇯🇵🇦#️⃣*️⃣1️⃣2⃣" + flag;
  const text = "raw #7 * 42 ≠ 0 ↔ 你好，cafe\u0301 क्‍ष";
  assert.equal(speechText(text + icons + "again🙂!", true), text + " again!");
  const reply = "[Hello❤️](url) [pause] <soft>世界🌏。</soft> *waves 👋*";
  assert.equal(speechText(reply, true), "Hello [pause] <soft>世界。</soft>");
  assert.equal(
    speechText(reply, false),
    "Hello [pause] <soft>世界。</soft> waves",
  );
  assert.deepEqual(speechParts(icons, false), []);
  assert.deepEqual(
    speechParts("[pause] <soft>" + icons + "</soft> *nods*", true),
    [],
  );
  const full = "a".repeat(readbackLimits.partLength);
  assert.deepEqual(speechParts(full + icons, true), [full]);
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
    speechText(text, true),
    "Visible label second Hello world & laughs A B C D",
  );
  assert.equal(
    speechText("*waves* ![x](private.png)\n\n~~~\nsecret\n~~~", true),
    "",
  );
  assert.deepEqual(speechParts("*waves*. *nods* …", true), []);
  assert.equal(
    speechText(
      "See ./private/a.png and /workspace/diagram.jpg?token=private here.",
      true,
    ),
    "See and here.",
  );
  assert.deepEqual(
    speechParts("*waves* data:image/png;base64,AAAA /private/file.webp", true),
    [],
  );
});

test("split the entire maximum length without losing words or splitting surrogate pairs", () => {
  const source = "𐐀".repeat(32000);
  const parts = speechParts(source, true);
  assert.ok(parts.length > 1 && parts.length <= readbackLimits.parts);
  assert.ok(
    parts.every((part) => Array.from(part).length <= readbackLimits.partLength),
  );
  assert.equal(parts.join(""), source);
  const sentence = "A word. ".repeat(4000);
  assert.equal(speechParts(sentence, true).join(" "), sentence.trim());
  assert.throws(() => speechParts(source + "x", true), {
    code: "READBACK_TEXT",
  });
});
