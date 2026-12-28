/** A null entry omits ordinary emphasis or an action the model cannot safely rewrite. */
export type ActionRewrites = readonly (string | null)[];

/** Bound the whole batch, including independent output and per-action growth limits. */
export const rewriteLimits = {
  actions: 12,
  actionLength: 240,
  totalLength: 1_024,
  responseLength: 3_072,
  maxTokens: 768,
  timeoutMs: 8_000,
} as const;

/** Never truncate a batch or shift a response to a different gap. */
export function canRewrite(actions: readonly string[]): boolean {
  return (
    actions.length > 0 &&
    actions.length <= rewriteLimits.actions &&
    actions.every(
      (action) =>
        action.length <= rewriteLimits.actionLength && /\p{L}/u.test(action),
    ) &&
    actions.join("").length <= rewriteLimits.totalLength
  );
}

/** Reject verbatim echoes and wholly unrelated words. Allow inflection, accents and single ideographs. */
function retainsWording(source: string, text: string): boolean {
  const words = (value: string) =>
    value
      .toLowerCase()
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  const original = words(source);
  const spoken = words(text);
  if (original === spoken) return false;
  for (const match of original.matchAll(/(?=(\p{Ideographic}|\p{L}{2}))/gu))
    if (spoken.includes(match[1]!)) return true;
  return false;
}

/** Permit one utterance, without markup, links, controls, emoji or a second sentence. */
function plainUtterance(text: string): boolean {
  return (
    text === text.trim() &&
    /^\p{L}[\p{L}\p{M}\p{N} '\u2019\u200c\u200d,،、，–—-]*[.!?…。！？؟।]?$/u.test(
      text,
    ) &&
    !/[\u20e3\ufe0f]/u.test(text)
  );
}

/** A single invalid replacement invalidates the batch. Check this again at the speech boundary. */
export function validRewrites(
  source: readonly string[],
  actions: unknown,
): actions is ActionRewrites {
  return (
    Array.isArray(actions) &&
    actions.length === source.length &&
    actions.every(
      (item, index) =>
        item === null ||
        (typeof item === "string" &&
          item.length <= source[index]!.length + 32 &&
          plainUtterance(item) &&
          retainsWording(source[index]!, item)),
    )
  );
}

/** Reject extra fields, duplicate keys, missing entries and unsafe text. */
export function decodeRewrites(
  source: readonly string[],
  text: string,
): ActionRewrites | undefined {
  if (typeof text !== "string" || text.length > rewriteLimits.responseLength)
    return;
  // Parse exactly one JSON array. A second "actions" property cannot override the first.
  const match = /^\s*\{\s*"actions"\s*:\s*(\[[\s\S]*\])\s*\}\s*$/.exec(text);
  if (!match) return;
  try {
    const actions: unknown = JSON.parse(match[1]!);
    if (validRewrites(source, actions)) return actions;
  } catch {
    // A parse error can contain a private excerpt.
  }
  return;
}

/** Bound the whole prepared batch before setting aside clear English first-person phrases. */
export function planActions(source: readonly string[]) {
  if (!canRewrite(source)) return;
  const pending: string[] = [];
  const direct = source.map((text) => {
    if (/^I(?:['’](?:m|d|ll|ve))? \p{L}/u.test(text) && plainUtterance(text))
      return /[\p{L}\p{M}\p{N}]$/u.test(text) ? text + "." : text;
    pending.push(text);
    return null;
  });
  return { pending, direct };
}

/** Undefined skips all actions. Otherwise only the unresolved gaps consume model results, including nulls. */
export function spokenActions(
  source: readonly string[],
  rewrites?: ActionRewrites,
): ActionRewrites | undefined {
  if (!rewrites) return;
  const plan = planActions(source);
  if (!plan) return;
  if (!validRewrites(plan.pending, rewrites)) return plan.direct;
  let index = 0;
  return plan.direct.map((text) => text ?? rewrites[index++] ?? null);
}
