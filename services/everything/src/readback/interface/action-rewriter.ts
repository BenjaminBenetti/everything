import type { OwnerScope } from "@everything/persistence/repository";
import type { InferenceSelection } from "@everything/provider-contracts/inference";
import type { ActionRewrites } from "../model/action-rewrite.js";

/** Only the published speaker's saved selection participates in readback. */
export interface SavedModels {
  getById(
    scope: OwnerScope,
    id: string,
  ): Promise<{ readonly inference: InferenceSelection | null } | undefined>;
}

/** A private playback decision. A later model edit invalidates these words. */
export interface RewrittenActions {
  readonly actions: ActionRewrites;
  verify(signal: AbortSignal): Promise<void>;
}

/** One isolated request for the saved speaker. Undefined means to omit all actions. */
export interface ActionRewriter {
  rewrite(
    ownerId: string,
    agentId: string,
    actions: readonly string[],
    signal: AbortSignal,
    beforeSend: () => Promise<void>,
  ): Promise<RewrittenActions | undefined>;

  /** Wait for late model lookups, including any owner connection refresh. */
  drain(): Promise<void>;
}
