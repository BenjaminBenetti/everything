import { gemoji } from "gemoji";

/** The name shown in the menu and the native text it inserts. */
export interface EmojiChoice {
  readonly name: string;
  readonly emoji: string;
}

/** Common chat spellings in addition to the names supplied by gemoji. */
const aliases = new Map<string, string[]>([
  ["+1", ["thumbs_up"]],
  ["-1", ["thumbs_down"]],
  ["heart", ["red_heart"]],
  ["tada", ["party_popper"]],
  ["wave", ["waving_hand"]],
  ["thinking", ["thinking_face"]],
  ["hugs", ["hugging_face"]],
  ["rofl", ["rolling_on_the_floor_laughing"]],
  ["joy", ["face_with_tears_of_joy"]],
  ["slightly_smiling_face", ["simple_smile"]],
  ["smiling_face_with_three_hearts", ["smiling_face_with_3_hearts"]],
  ["white_check_mark", ["check_mark"]],
  ["woman_technologist", ["female-technologist"]],
  ["man_technologist", ["male-technologist"]],
]);

/** Break prefix ties in favor of frequent reactions, then keep the catalog's order. */
const favorites = [
  "smile",
  "heart",
  "joy",
  "tada",
  "rocket",
  "fire",
  "eyes",
  "wave",
  "+1",
  "-1",
  "thinking",
  "heart_eyes",
  "clap",
  "pray",
  "white_check_mark",
  "blush",
  "wink",
  "laughing",
  "sparkles",
  "ok_hand",
  "100",
];

/** Accept either word separator, preserving the sign in :-1:. */
function normalize(name: string): string {
  return name.toLowerCase().replace(/(?!^)-/g, "_");
}

const byName = new Map<string, EmojiChoice>();
const catalog = gemoji.map(({ emoji, names, tags }) => {
  const primary = names[0]!;
  const codes = [...names, ...(aliases.get(primary) ?? [])].map((name) => {
    const key = normalize(name);
    byName.set(key, { name, emoji });
    return { key, name };
  });
  const rank = favorites.indexOf(primary);
  return { emoji, codes, tags, rank: rank < 0 ? favorites.length : rank };
});
catalog.sort((a, b) => a.rank - b.rank);

/** A closing colon only completes an actual name. Search keywords stay literal. */
export function exactEmoji(query: string): EmojiChoice | undefined {
  return byName.get(normalize(query));
}

/**
 * Show a glyph once, using the alias that matched. Only visit the catalog for an active
 * shortcode, stopping early for broad prefixes. Capacity is in textarea UTF-16 code units.
 */
export function emojiChoices(query: string, capacity: number): EmojiChoice[] {
  const key = normalize(query);
  const exact = byName.get(key);
  const choices: EmojiChoice[] = [];
  if (exact && exact.emoji.length <= capacity) choices.push(exact);
  const related: EmojiChoice[] = [];
  const limit = 6;
  for (const { emoji, codes, tags } of catalog) {
    if (emoji === exact?.emoji || emoji.length > capacity) continue;
    const prefix = codes.find((code) => code.key.startsWith(key));
    if (prefix) {
      choices.push({ name: prefix.name, emoji });
      if (choices.length === limit) return choices;
    } else if (key.length >= 2 && related.length < limit) {
      const part = codes.find((code) => code.key.includes(key));
      if (part || tags.some((tag) => tag.startsWith(key)))
        related.push({ name: (part ?? codes[0]!).name, emoji });
    }
  }
  return choices.concat(related).slice(0, limit);
}
