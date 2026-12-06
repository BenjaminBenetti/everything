import type { ProviderId } from "@everything/provider-contracts";
import {
  inferenceSpeeds,
  type InferenceEffort,
  type InferenceSelection,
  type InferenceSpeed,
  type ProviderModel,
} from "@everything/provider-contracts/inference";

/** Keep dependent choices in the teammate draft so avatar selection and retries preserve them. */
export interface InferenceDraft {
  readonly provider: ProviderId | "";
  readonly model: string;
  readonly effort: InferenceEffort | "";
  readonly speed: InferenceSpeed;
  /** The owner's context limit in tokens; omitted means the model's full window. */
  readonly contextLimit?: number;
}

/** The draft's context limit as a spread, so the full window leaves the field out. */
function limitOf(draft: { readonly contextLimit?: number }) {
  return draft.contextLimit !== undefined
    ? { contextLimit: draft.contextLimit }
    : {};
}

/**
 * A saved selection as an editable draft; selections saved before speeds existed request standard,
 * and a selection without a context limit uses the model's full window.
 */
export function inferenceDraft(
  saved: InferenceSelection | null | undefined,
): InferenceDraft {
  return saved
    ? {
        provider: saved.provider,
        model: saved.model,
        effort: saved.effort,
        speed: saved.speed ?? "standard",
        ...limitOf(saved),
      }
    : { provider: "", model: "", effort: "", speed: "standard" };
}

/**
 * Changing providers clears every dependent setting instead of silently retaining an invalid choice.
 * The context limit is the owner's spending choice rather than the model's, so it stays.
 */
export function withProvider(
  draft: InferenceDraft,
  provider: ProviderId | "",
): InferenceDraft {
  return {
    provider,
    model: "",
    effort: "",
    speed: "standard",
    ...limitOf(draft),
  };
}

/** Set the owner's context limit, or clear it with null to use the model's full window. */
export function withContextLimit(
  draft: InferenceDraft,
  limit: number | null,
): InferenceDraft {
  const { contextLimit: _previous, ...rest } = draft;
  return limit === null ? rest : { ...rest, contextLimit: limit };
}

/**
 * A different model starts at its supported default effort at standard speed, so no paid speed
 * carries over; the context limit stays, as it does across providers.
 */
export function withModel(
  draft: InferenceDraft,
  id: string,
  model: ProviderModel | undefined,
): InferenceDraft {
  return {
    ...draft,
    model: id,
    effort: model?.defaultEffort ?? "",
    speed: "standard",
  };
}

/**
 * Speeds a model offers, none without a model; an API from before speeds existed lists none, which
 * means standard only.
 */
export function offeredSpeeds(
  model: ProviderModel | undefined,
): readonly InferenceSpeed[] {
  return model ? (model.speeds ?? ["standard"]) : [];
}

/** Whether the model offers Fast mode. */
export function offersFast(model: ProviderModel | undefined): boolean {
  return offeredSpeeds(model).includes("fast");
}

/** A speed beyond standard, which uses more of the plan or credits. */
type PaidSpeed = Exclude<InferenceSpeed, "standard">;

/** How the editor offers a model's speeds: not at all, Fast mode's switch, or a menu with Ultrafast. */
export interface SpeedControl {
  readonly kind: "none" | "switch" | "menu";
  /** The menu's speeds in order, each marked with whether the model offers it. */
  readonly choices: readonly {
    readonly speed: InferenceSpeed;
    readonly offered: boolean;
  }[];
  /** A saved paid speed the model doesn't offer, shown so it can be changed before saving. */
  readonly unsupported?: PaidSpeed;
}

/**
 * The speed control for a draft's speed on a model. Ultrafast needs a menu; a model that offers
 * only Fast keeps its switch. A saved paid speed the model doesn't offer stays visible, unavailable,
 * rather than being replaced by another speed.
 */
export function speedControl(
  speed: InferenceSpeed,
  model: ProviderModel | undefined,
): SpeedControl {
  const offered = offeredSpeeds(model);
  const paid = speed !== "standard" ? speed : undefined;
  const unsupported =
    model && paid && !offered.includes(paid) ? paid : undefined;
  const flags = unsupported ? { unsupported } : {};
  if (model && (offered.includes("ultrafast") || paid === "ultrafast"))
    return {
      kind: "menu",
      choices: inferenceSpeeds
        .filter((choice) => offered.includes(choice) || choice === paid)
        .map((choice) => ({
          speed: choice,
          offered: offered.includes(choice),
        })),
      ...flags,
    };
  return {
    kind: offered.includes("fast") || unsupported ? "switch" : "none",
    choices: [],
    ...flags,
  };
}

/**
 * A saved effort the model no longer offers, kept in the draft and shown so the owner can choose
 * another before saving, rather than being replaced by a different level.
 */
export function unsupportedDraftEffort(
  draft: InferenceDraft,
  model: ProviderModel | undefined,
): InferenceEffort | undefined {
  return model && draft.effort && !model.efforts.includes(draft.effort)
    ? draft.effort
    : undefined;
}

/** Whether the draft uses only an effort and speed the model supports. */
export function isSupportedDraft(
  draft: InferenceDraft,
  model: ProviderModel | undefined,
): boolean {
  return (
    !!model &&
    !!draft.effort &&
    model.efforts.includes(draft.effort) &&
    offeredSpeeds(model).includes(draft.speed)
  );
}

/** Whether the draft differs from the saved selection. */
export function isChangedDraft(
  draft: InferenceDraft,
  saved: InferenceSelection | null | undefined,
): boolean {
  const current = inferenceDraft(saved);
  return (
    draft.provider !== current.provider ||
    draft.model !== current.model ||
    draft.effort !== current.effort ||
    draft.speed !== current.speed ||
    draft.contextLimit !== current.contextLimit
  );
}

/**
 * The complete selection to save, or undefined while a choice is still missing. Standard is sent
 * as no speed, which the API reads the same way and which an API from before speeds existed accepts,
 * and the full window is sent as no context limit.
 */
export function draftSelection(
  draft: InferenceDraft,
): InferenceSelection | undefined {
  const { provider, model, effort, speed } = draft;
  return provider && model && effort
    ? {
        provider,
        model,
        effort,
        ...(speed !== "standard" ? { speed } : {}),
        ...limitOf(draft),
      }
    : undefined;
}
