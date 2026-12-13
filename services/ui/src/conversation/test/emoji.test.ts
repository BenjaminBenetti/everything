import assert from "node:assert/strict";
import { test } from "node:test";
import { gemoji } from "gemoji";
import { emojiChoices, exactEmoji } from "../model/emoji-catalog.js";
import { emojiToken } from "../model/emoji-token.js";

/** Look up the token at the end of a draft. */
const token = (text: string) => emojiToken(text, text.length);

test("every bundled shortcode can be typed and resolves to the original Unicode sequence", () => {
  for (const { names, emoji } of gemoji) {
    for (const name of names) {
      assert.equal(token(`:${name}`)?.query, name);
      assert.equal(exactEmoji(name)?.emoji, emoji, name);
    }
  }
});

test("common reactions and alternate spellings complete case-insensitively", () => {
  for (const [name, emoji] of Object.entries({
    "+1": "👍",
    "-1": "👎",
    thumbsUP: "👍",
    thumbs_down: "👎",
    heart: "❤️",
    Heart_Eyes: "😍",
    "heart-eyes": "😍",
    THiNking_face: "🤔",
    smile: "😄",
    joy: "😂",
    rocket: "🚀",
    party_popper: "🎉",
    "female-technologist": "👩‍💻",
    t_rex: "🦖",
  })) {
    assert.equal(exactEmoji(name)?.emoji, emoji, name);
  }
  for (const name of [
    "not_an_emoji",
    "constructor",
    "__proto__",
    "pleased",
    "smi",
  ])
    assert.equal(exactEmoji(name), undefined);
});

test("search ranks exact aliases and common prefixes first, with no repeated glyphs", () => {
  assert.deepEqual(emojiChoices("thum", 20).slice(0, 2), [
    { name: "thumbsup", emoji: "👍" },
    { name: "thumbsdown", emoji: "👎" },
  ]);
  assert.deepEqual(emojiChoices("ThumbS_U", 20)[0], {
    name: "thumbs_up",
    emoji: "👍",
  });
  assert.deepEqual(emojiChoices("poop", 20)[0], { name: "poop", emoji: "💩" });
  assert.equal(emojiChoices("sm", 20)[0]?.name, "smile");
  assert.equal(emojiChoices("hear", 20)[0]?.name, "heart");
  assert.equal(emojiChoices("t", 20)[0]?.name, "tada");
  assert.ok(
    emojiChoices("pleased", 20).some((choice) => choice.name === "smile"),
  );
  assert.deepEqual(emojiChoices("no_such_shortcode", 20), []);
  const choices = emojiChoices("thumb", 20);
  assert.equal(
    new Set(choices.map((choice) => choice.emoji)).size,
    choices.length,
  );
});

test("a choice must fit in full, counting surrogate pairs, selectors and joiners", () => {
  for (const name of ["heart", "rocket", "woman_technologist", "wales"]) {
    const exact = exactEmoji(name)!;
    const units = exact.emoji.length;
    assert.deepEqual(emojiChoices(name, units)[0], exact);
    assert.ok(
      !emojiChoices(name, units - 1).some(
        (choice) => choice.emoji === exact.emoji,
      ),
    );
  }
});

test("only the shortcode before the caret is active, including after emoji or punctuation", () => {
  const prefix = "Earlier :wave: 👩‍💻";
  const text = prefix + ":SmI";
  assert.deepEqual(emojiToken(text + "more :joy:", text.length), {
    start: prefix.length,
    end: text.length,
    query: "SmI",
  });
  for (const left of [
    "",
    "Hi (",
    "\n",
    "❤️",
    "👍🏽",
    "🇨🇦",
    "1️⃣",
    "See https://example.com\n",
  ])
    assert.equal(token(left + ":fire")?.query, "fire", left);
});

test("times, midword colons, URLs, escapes and code are literal", () => {
  for (const text of [
    ":",
    "Done:",
    ":name:",
    ":smi ",
    "10:30",
    "18:10:45",
    "word:heart",
    "東京:smile",
    "\\:joy",
    "https://example.com/:wave",
    "http://example.org/q=:rocket",
    "www.example.org/(:fire",
    "[x](:eyes",
    "    :fire",
    "\t:fire",
    "Use `print :heart",
    "Use ``print ` :wave",
    "```ts\nconst x = `\n:fire",
    "  ~~~\n```\n:joy",
    "````\n```\n:rocket",
  ])
    assert.equal(token(text), null, text);
  for (const left of [
    "Use `print :joy:` ",
    "```js\ncode\n```\n",
    "~~~\ncode\n~~~\n",
    "\\` ",
  ])
    assert.equal(token(left + ":wave")?.query, "wave", left);
});
