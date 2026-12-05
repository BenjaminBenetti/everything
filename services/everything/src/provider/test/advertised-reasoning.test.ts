import assert from "node:assert/strict";
import { test } from "node:test";
import {
  anthropicReasoning,
  chatGptReasoning,
  xaiReasoning,
} from "../adapter/advertised-reasoning.js";

/** Codex-shaped reasoning entries for the given provider values. */
function levels(
  ...efforts: string[]
): { effort: string; description: string }[] {
  return efforts.map((effort) => ({ effort, description: effort }));
}

/** An Anthropic capability flag. */
const support = (supported: boolean) => ({ supported });

/** Claude capabilities with adaptive thinking and the given effort flags. */
function claude(effort: Record<string, unknown>, adaptive = true): unknown {
  return {
    effort,
    thinking: { supported: true, types: { adaptive: support(adaptive) } },
  };
}

test("ChatGPT reasoning lists become the model's complete set of sendable levels", () => {
  assert.deepEqual(
    chatGptReasoning({
      slug: "gpt-new",
      supported_reasoning_levels: levels("none", "low", "high", "low"),
      default_reasoning_level: "high",
    }),
    {
      levels: {
        off: "none",
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: null,
        max: null,
      },
      defaultEffort: "high",
    },
  );
});

test("ChatGPT levels the runtime cannot send are dropped rather than offered", () => {
  const reasoning = chatGptReasoning({
    supported_reasoning_levels: levels("ultra", "persistent", "XHIGH", "max"),
    default_reasoning_level: "ultra",
  });
  assert.deepEqual(
    Object.entries(reasoning!.levels).filter(([, value]) => value !== null),
    [["max", "max"]],
  );
  assert.equal(reasoning!.defaultEffort, undefined);
});

test("ChatGPT defaults outside the listed levels are ignored", () => {
  assert.equal(
    chatGptReasoning({
      supported_reasoning_levels: levels("low"),
      default_reasoning_level: "medium",
    })!.defaultEffort,
    undefined,
  );
});

test("missing or malformed ChatGPT reasoning lists report nothing instead of a guess", () => {
  for (const entry of [
    null,
    "gpt-new",
    { slug: "gpt-new" },
    { supported_reasoning_levels: null },
    { supported_reasoning_levels: "low,medium" },
    { supported_reasoning_levels: { effort: "low" } },
    { supported_reasoning_levels: ["low", "medium"] },
    { supported_reasoning_levels: [{ effort: "low" }, { effort: 3 }] },
    { supported_reasoning_levels: [{ effort: "low" }, null] },
    { supported_reasoning_levels: levels(...Array(33).fill("low")) },
  ])
    assert.equal(chatGptReasoning(entry), undefined, JSON.stringify(entry));
});

test("an empty ChatGPT reasoning list reports that the model accepts no levels", () => {
  const reasoning = chatGptReasoning({ supported_reasoning_levels: [] });
  assert.ok(Object.values(reasoning!.levels).every((value) => value === null));
});

test("xAI reasoning-effort lists become the model's complete set of sendable levels", () => {
  assert.deepEqual(
    xaiReasoning({
      id: "grok-new",
      capabilities: {
        reasoning_effort: ["none", "low", "xhigh", "persistent", "low"],
        default_reasoning_effort: "xhigh",
      },
    }),
    {
      levels: {
        off: "none",
        minimal: null,
        low: "low",
        medium: null,
        high: null,
        xhigh: "xhigh",
        max: null,
      },
      defaultEffort: "xhigh",
    },
  );
  // A default the model doesn't list, or none at all, is not offered as one.
  for (const default_reasoning_effort of ["high", null, undefined])
    assert.equal(
      xaiReasoning({
        capabilities: { reasoning_effort: ["low"], default_reasoning_effort },
      })!.defaultEffort,
      undefined,
    );
});

test("an empty xAI reasoning-effort list reports that the model accepts no levels", () => {
  const reasoning = xaiReasoning({ capabilities: { reasoning_effort: [] } });
  assert.ok(Object.values(reasoning!.levels).every((value) => value === null));
});

test("missing or malformed xAI capabilities report nothing instead of a guess", () => {
  for (const entry of [
    null,
    "grok-new",
    { id: "grok-new" },
    { capabilities: null },
    { capabilities: {} },
    { capabilities: { reasoning_effort: "low" } },
    { capabilities: { reasoning_effort: ["low", 3] } },
    { capabilities: { reasoning_effort: [{ effort: "low" }] } },
    { capabilities: { reasoning_effort: Array(33).fill("low") } },
    // ChatGPT's field names are not xAI's.
    { supported_reasoning_levels: levels("low") },
  ])
    assert.equal(xaiReasoning(entry), undefined, JSON.stringify(entry));
});

test("Claude effort capabilities map each level, and never report minimal or off", () => {
  assert.deepEqual(
    anthropicReasoning(
      claude({
        supported: true,
        low: support(true),
        medium: support(true),
        high: support(true),
        xhigh: null,
        max: support(false),
      }),
    ),
    {
      levels: {
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: null,
        max: null,
      },
    },
  );
  // Neither is an Anthropic effort level, so neither is reported, whatever low's flag says.
  for (const low of [true, false]) {
    const { levels } = anthropicReasoning(
      claude({
        supported: true,
        low: support(low),
        medium: support(true),
        high: support(true),
        xhigh: support(true),
        max: support(true),
      }),
    )!;
    assert.ok(!Object.hasOwn(levels, "minimal"));
    assert.ok(!Object.hasOwn(levels, "off"));
  }
});

/** Complete Claude effort flags with every level supported. */
const allEfforts = {
  supported: true,
  low: support(true),
  medium: support(true),
  high: support(true),
  xhigh: support(true),
  max: support(true),
};

test("missing or malformed Claude capabilities report nothing, so no effort is offered", () => {
  for (const capabilities of [
    null,
    undefined,
    {},
    { effort: allEfforts },
    { effort: allEfforts, thinking: { supported: true } },
    { effort: allEfforts, thinking: { types: { adaptive: support(true) } } },
    claude({ ...allEfforts, supported: undefined }),
    claude({ ...allEfforts, supported: "true" }),
    claude({ ...allEfforts, medium: undefined }),
    claude({ ...allEfforts, high: { supported: "yes" } }),
    claude({ ...allEfforts, max: null }),
    // A negative top-level flag still needs well-formed level flags to be trusted.
    claude({ ...allEfforts, supported: false, low: undefined }),
  ])
    assert.equal(
      anthropicReasoning(capabilities),
      undefined,
      JSON.stringify(capabilities),
    );
});

test("Claude models reporting no effort, adaptive thinking, or thinking accept none of the levels", () => {
  const none = {
    low: null,
    medium: null,
    high: null,
    xhigh: null,
    max: null,
  };
  for (const capabilities of [
    // Effort withdrawn, even where a contradicting level flag says otherwise.
    claude({ ...allEfforts, supported: false }),
    // Adaptive thinking rejected: the runtime sends an effort only with it.
    claude(allEfforts, false),
    // Thinking reported unsupported overrides a contradicting adaptive flag.
    {
      effort: allEfforts,
      thinking: { supported: false, types: { adaptive: support(true) } },
    },
  ])
    assert.deepEqual(
      anthropicReasoning(capabilities),
      { levels: none },
      JSON.stringify(capabilities),
    );
});
