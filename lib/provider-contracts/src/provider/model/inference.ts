import type { ProviderConnection, ProviderId } from "./provider.js";

/** Effort settings understood by the inference runtime. */
export const inferenceEfforts = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type InferenceEffort = (typeof inferenceEfforts)[number];

/**
 * Serving speeds a teammate can request. Fast and Ultrafast run the same model and effort faster
 * at a higher usage cost; standard requests no speed, so the provider's default applies.
 */
export const inferenceSpeeds = ["standard", "fast", "ultrafast"] as const;
export type InferenceSpeed = (typeof inferenceSpeeds)[number];

/**
 * Where a model's effort levels come from: the provider's own model list, or neither, in which case
 * only the provider's default effort is offered. `catalog` is no longer produced; it remains so
 * responses from earlier versions stay readable.
 */
export const effortSources = ["provider", "catalog", "unknown"] as const;
export type EffortSource = (typeof effortSources)[number];

/**
 * Provenance of a model's own context window: the provider's model list, or a planning fallback
 * that is not a provider limit. `catalog` is no longer produced.
 */
export type ContextSource = "provider" | "catalog" | "fallback";

/**
 * Bounds of the context limit an owner can set below a model's own window. The minimum leaves a
 * teammate's instructions and tools room to work and to compact; the maximum bounds untrusted input.
 */
export const contextLimitBounds = {
  minimum: 64_000,
  maximum: 100_000_000,
} as const;

/**
 * Provenance of image support; unknown never grants permission to send pixels. Only `provider` and
 * `unknown` are produced; `documentation` and `catalog` remain readable from earlier versions.
 */
export type ImageSource = "provider" | "documentation" | "catalog" | "unknown";

/** Small, credential-free snapshot of one backend resolution, also used for compaction. */
export interface EffectiveModel {
  readonly provider: ProviderId;
  readonly model: string;
  /** The context the runtime works within: the model's own window, or the owner's lower limit. */
  readonly contextWindow: number;
  /** Where the model's own window came from, whether or not a limit lowers it. */
  readonly contextSource: ContextSource;
  /** The owner's context limit, when one is set, even where the model's window is already lower. */
  readonly contextLimit?: number;
  /** Null means unconfirmed, rather than a provider-declared lack of support. */
  readonly imageInput: boolean | null;
  readonly imageSource: ImageSource;
}

/** One complete choice, replaced atomically when a teammate is edited. */
export interface InferenceSelection {
  readonly provider: ProviderId;
  readonly model: string;
  readonly effort: InferenceEffort;
  /** Requested serving speed; selections saved before speeds existed omit it and mean standard. */
  readonly speed?: InferenceSpeed;
  /**
   * The most context the teammate works within before compacting, to spend fewer tokens per
   * request. Omitted means the model's own window; a limit at or above that window changes nothing.
   */
  readonly contextLimit?: number;
}

/** Safe model metadata; available efforts and speeds depend on the selected model. */
export interface ProviderModel {
  readonly id: string;
  readonly name: string;
  readonly efforts: readonly InferenceEffort[];
  readonly defaultEffort: InferenceEffort;
  /** Where `efforts` was learned, so a model without known effort levels can say so. */
  readonly effortSource: EffortSource;
  /**
   * Always includes standard. Includes fast and ultrafast only where the account's model list
   * offers them for this model.
   */
  readonly speeds: readonly InferenceSpeed[];
  /** The model's own context window, before any limit an owner sets. */
  readonly contextWindow: number;
  /** Where `contextWindow` was learned; a fallback is an estimate, not a provider limit. */
  readonly contextSource: ContextSource;
}

/** A successful connection remains usable until a check fails or it is disconnected. */
export function isActiveProvider(connection: ProviderConnection): boolean {
  return (
    connection.configured &&
    connection.verifiedAt !== null &&
    connection.status !== "error" &&
    connection.status !== "disconnected"
  );
}
