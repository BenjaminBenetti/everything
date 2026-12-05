import type { InferenceEffort } from "@everything/provider-contracts/inference";
import type { AdvertisedReasoning } from "../interface/provider-models.js";

/** Most reasoning entries accepted for one model, so a malformed list can't grow without bound. */
const maximumLevels = 32;

// ===========================================
// Responses reasoning values
// ===========================================

/**
 * Reasoning values the runtime can send as Responses `reasoning.effort`, by effort level. `none`
 * turns reasoning off. Values the runtime has no effort level for, such as `ultra`, are left out,
 * so they are never offered.
 */
const responsesValues: Readonly<Record<string, InferenceEffort>> = {
  none: "off",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

/**
 * Effort levels from a model's complete list of Responses reasoning values and its default, or
 * undefined when any listed value is malformed. Every level the list leaves out is unsupported.
 */
function responsesReasoning(
  listed: readonly unknown[],
  defaultValue: unknown,
): AdvertisedReasoning | undefined {
  const efforts = new Set<InferenceEffort>();
  for (const value of listed) {
    // One malformed entry makes the whole list untrustworthy as the model's complete set.
    if (typeof value !== "string") return undefined;
    const effort = Object.hasOwn(responsesValues, value)
      ? responsesValues[value]
      : undefined;
    if (effort) efforts.add(effort);
  }
  const levels = Object.fromEntries(
    Object.entries(responsesValues).map(([value, effort]) => [
      effort,
      efforts.has(effort) ? value : null,
    ]),
  );
  const defaultEffort =
    typeof defaultValue === "string" &&
    Object.hasOwn(responsesValues, defaultValue)
      ? responsesValues[defaultValue]
      : undefined;
  return {
    levels,
    ...(defaultEffort && efforts.has(defaultEffort) ? { defaultEffort } : {}),
  };
}

// ===========================================
// ChatGPT
// ===========================================

/**
 * Effort levels from one ChatGPT model-list entry, or undefined when the entry has none or they are
 * malformed. The sign-in model list documents only `slug`, `display_name`, and `visibility`
 * (https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference); this reads
 * the optional `supported_reasoning_levels` and `default_reasoning_level` only when present, in
 * the shape Codex's open-source `ModelInfo` defines (`[{ effort, description }]`, see
 * https://github.com/openai/codex/blob/main/codex-rs/protocol/src/openai_models.rs). The list is
 * the model's complete set, so every level it leaves out is unsupported.
 */
export function chatGptReasoning(
  entry: unknown,
): AdvertisedReasoning | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const { supported_reasoning_levels: listed, default_reasoning_level } =
    entry as Record<string, unknown>;
  if (!Array.isArray(listed) || listed.length > maximumLevels) return undefined;
  return responsesReasoning(
    listed.map((item) => (item as { effort?: unknown } | null)?.effort),
    default_reasoning_level,
  );
}

// ===========================================
// xAI
// ===========================================

/**
 * Effort levels from one xAI model-list entry's `capabilities`, or undefined when it reports none
 * or they are malformed. `capabilities.reasoning_effort` lists the Responses `reasoning.effort`
 * values the model accepts, such as `none`, `low`, and `xhigh`, and `default_reasoning_effort`
 * the one it uses unasked (https://docs.x.ai/developers/rest-api-reference/inference/models). The
 * list is the model's complete set: a model listing none accepts no effort setting.
 */
export function xaiReasoning(entry: unknown): AdvertisedReasoning | undefined {
  const capabilities = (entry as { capabilities?: unknown } | null)
    ?.capabilities;
  if (typeof capabilities !== "object" || capabilities === null)
    return undefined;
  const { reasoning_effort: listed, default_reasoning_effort } =
    capabilities as Record<string, unknown>;
  if (!Array.isArray(listed) || listed.length > maximumLevels) return undefined;
  return responsesReasoning(listed, default_reasoning_effort);
}

// ===========================================
// Anthropic
// ===========================================

/** Anthropic effort levels sent unchanged as `output_config.effort`. */
const anthropicLevels = ["low", "medium", "high", "xhigh", "max"] as const;

/** A `CapabilitySupport` object's flag, or undefined when the value isn't one. */
function supportFlag(value: unknown): boolean | undefined {
  const supported = (value as { supported?: unknown } | null)?.supported;
  return typeof supported === "boolean" ? supported : undefined;
}

/**
 * Effort levels from one Claude model's `capabilities`
 * (https://platform.claude.com/docs/en/api/models/list), or undefined when the flags they depend
 * on are missing or malformed. The runtime sends an effort only with adaptive thinking, so a model
 * reporting no thinking, no adaptive thinking, or no effort accepts none of the levels; a reported
 * `false` wins over any contradicting nested flag. Minimal and off aren't Anthropic effort levels,
 * so they are never reported and never offered with an effort.
 */
export function anthropicReasoning(
  capabilities: unknown,
): AdvertisedReasoning | undefined {
  if (typeof capabilities !== "object" || capabilities === null)
    return undefined;
  const { effort, thinking } = capabilities as Record<string, unknown>;
  const thinks = supportFlag(thinking);
  const adaptive = supportFlag(
    (thinking as { types?: { adaptive?: unknown } } | null)?.types?.adaptive,
  );
  const effortSupported = supportFlag(effort);
  if (
    thinks === undefined ||
    adaptive === undefined ||
    effortSupported === undefined
  )
    return undefined;
  const accepted = thinks && adaptive && effortSupported;
  const levels: Partial<Record<InferenceEffort, string | null>> = {};
  for (const level of anthropicLevels) {
    const value = (effort as Record<string, unknown>)[level];
    // The API reports a null xhigh for models without that level.
    const supported =
      level === "xhigh" && value === null ? false : supportFlag(value);
    if (supported === undefined) return undefined;
    levels[level] = accepted && supported ? level : null;
  }
  return { levels };
}
