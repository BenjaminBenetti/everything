import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  ExtensionFactory,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import type {
  EffectiveModel,
  InferenceSelection,
} from "@everything/provider-contracts/inference";
import type { ProviderId } from "@everything/provider-contracts";
import type { ModelMetadata } from "../../provider/interface/provider-models.js";

/** Resolve runtime metadata independently of account availability and credentials. */
export interface RuntimeModelCatalog {
  /**
   * Bind the limits, image input, and effort levels the provider reports for a model to its
   * endpoint, within the owner's context limit if one is set. Model choices are described from the
   * same binding, so only offered efforts are sent.
   */
  resolve(
    provider: ProviderId,
    id: string,
    baseUrl: string,
    limits?: ModelMetadata,
    contextLimit?: number,
  ): Model<Api> & { readonly resolution?: EffectiveModel };
}

/** An isolated Pi model runtime containing one owner's explicit selection. */
export interface InferenceRuntime {
  readonly info?: EffectiveModel | undefined;
  /** Identify each session's compaction requests to the owner-scoped provider stream. */
  readonly compactionExtension: ExtensionFactory;
  readonly models: ModelRuntime;
  readonly model: Model<Api> & {
    readonly resolution?: EffectiveModel | undefined;
  };
}

/** Prepare inference independently of workspace and session persistence. */
export interface InferenceRuntimeFactory {
  /** Refuse inaccessible providers and incompatible model settings. */
  create(
    ownerId: string,
    selection: InferenceSelection,
  ): Promise<InferenceRuntime>;
}
