import {
  contextLimitBounds,
  type ProviderModel,
} from "@everything/provider-contracts/inference";
import { contextTokens } from "./context-budget.js";

/** Round limits an owner can choose, from the smallest a teammate works well within. */
const presets = [
  64_000, 96_000, 128_000, 200_000, 256_000, 400_000, 512_000, 1_000_000,
].filter((tokens) => tokens >= contextLimitBounds.minimum);

/** A token count as people read it, such as "128,000". */
function tokenCount(tokens: number): string {
  return tokens.toLocaleString("en-US");
}

/** The model's own window, when the API reports one; an API from before limits existed doesn't. */
function modelWindow(model: ProviderModel | undefined): number | undefined {
  return model && contextTokens(model.contextWindow)
    ? model.contextWindow
    : undefined;
}

/**
 * Limits an owner can choose for a model, largest first: the round limits below its own window, so
 * every choice lowers it, and a saved limit that isn't one of them, so it stays visible. Without a
 * reported window every round limit is offered, since the server never raises a window.
 */
export function contextLimitChoices(
  model: ProviderModel | undefined,
  limit: number | null,
): readonly number[] {
  if (!model) return limit === null ? [] : [limit];
  const window = modelWindow(model) ?? Infinity;
  const choices = presets.filter((tokens) => tokens < window);
  if (limit !== null && !choices.includes(limit)) choices.push(limit);
  return choices.sort((a, b) => b - a);
}

/** Whether a saved limit lowers nothing, because the model's own window is no larger. */
export function contextLimitUnused(
  model: ProviderModel | undefined,
  limit: number | null,
): boolean {
  const window = modelWindow(model);
  return window !== undefined && limit !== null && limit >= window;
}

/** Plain wording for the limit in the editor, its summary, and the saved teammate details. */
export const contextLimitLabels = {
  field: "Context limit",
  /** The model's own window, which is the default; an estimate is named as one. */
  full(model: ProviderModel | undefined): string {
    const window = modelWindow(model);
    if (window === undefined) return "Model’s full window";
    return model?.contextSource === "fallback"
      ? `Model’s full window (not reported; about ${tokenCount(window)} tokens)`
      : `Model’s full window (${tokenCount(window)} tokens)`;
  },
  option(tokens: number): string {
    return `${tokenCount(tokens)} tokens`;
  },
  hint: "A lower limit makes the teammate summarize older parts of the conversation sooner, so each request sends fewer tokens and costs less. It may remember less detail from earlier in the conversation.",
  unused:
    "This model’s window is already no larger than the saved limit, so the limit has no effect with this model.",
  summary(tokens: number): string {
    return `${new Intl.NumberFormat("en-US", { notation: "compact" }).format(tokens)} context`;
  },
  /** The context row's value when the owner's limit is what sets it. */
  limited(tokens: number): string {
    return `${tokenCount(tokens)} tokens (your limit)`;
  },
} as const;
