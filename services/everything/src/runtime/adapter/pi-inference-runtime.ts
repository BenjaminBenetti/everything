import {
  getSupportedThinkingLevels,
  InMemoryCredentialStore,
  lazyStream,
  type Api,
  type Model,
  type ThinkingLevel,
} from "@earendil-works/pi-ai";
import { streamSimple as anthropicStream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as responsesStream } from "@earendil-works/pi-ai/api/openai-responses";
import { streamSimple as completionsStream } from "@earendil-works/pi-ai/api/openai-completions";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { InferenceSelection } from "@everything/provider-contracts/inference";
import type { ProviderAccess } from "../../provider/interface/provider-access.js";
import type { ProviderModels } from "../../provider/interface/provider-models.js";
import { providerFetch } from "../../provider/adapter/provider-fetch.js";
import { xaiApiAddress } from "../../provider/model/xai-api.js";
import { bearerToken } from "../../provider/model/bearer-token.js";
import type {
  InferenceRuntime,
  InferenceRuntimeFactory,
  RuntimeModelCatalog,
} from "../interface/inference-runtime.js";
import type { ProviderId } from "@everything/provider-contracts";
import {
  FastModeUnsupportedError,
  UltrafastModeUnsupportedError,
} from "../../provider/error/provider-errors.js";
import { requestedSpeed } from "../model/speed-support.js";
import { speedProtocols } from "./speed-protocols.js";
import { SpeedRequest } from "./speed-request.js";
import { observeProviderRequests } from "../../telemetry/adapter/provider-request-telemetry.js";
import { promptDiagnostics } from "../../telemetry/service/prompt-diagnostics.js";

/**
 * The effort a request asks for, kept only when the model reports it. A teammate's own effort was
 * validated against the same levels; an internal caller's fixed level, such as a background
 * summary's `minimal`, is left out where the model doesn't report it, so the request runs at the
 * provider's default. Pi would otherwise send its nearest level, or switch Claude to token-budget
 * thinking and raise the caller's output cap to make room for it.
 */
function reportedEffort(
  model: Model<Api>,
  effort: ThinkingLevel | undefined,
): ThinkingLevel | undefined {
  return effort && getSupportedThinkingLevels(model).includes(effort)
    ? effort
    : undefined;
}

/** Adapt owner-scoped connections to Pi without writing decrypted credentials to workspace files. */
export class PiInferenceRuntimeFactory implements InferenceRuntimeFactory {
  // ===========================================
  // Construction
  // ===========================================

  /** Receive account access, selection validation, model metadata, and replaceable transport. */
  constructor(
    private readonly connections: ProviderAccess,
    private readonly choices: Pick<ProviderModels, "select">,
    private readonly capabilities: RuntimeModelCatalog,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  // ===========================================
  // Runtime preparation
  // ===========================================

  /**
   * Pin the selected model with the limits its server reports, and refresh connection access before
   * every inference request. Every request carries the selected speed and records the speed served.
   */
  async create(
    ownerId: string,
    selection: InferenceSelection,
  ): Promise<InferenceRuntime> {
    const discovered = await this.choices.select(ownerId, selection);
    const protocol = speedProtocols[selection.provider];
    // Selection validation made the same decision; a paid speed is never replaced by another.
    const requested = requestedSpeed(
      selection.provider,
      discovered,
      selection.speed,
    );
    if (
      (selection.speed ?? "standard") !== "standard" &&
      !(requested && protocol)
    )
      throw selection.speed === "ultrafast"
        ? new UltrafastModeUnsupportedError()
        : new FastModeUnsupportedError();
    const connection = await this.connections.access(
      ownerId,
      selection.provider,
    );
    const baseUrl = this.address(selection.provider, connection.baseUrl);
    const model = this.capabilities.resolve(
      selection.provider,
      selection.model,
      baseUrl,
      discovered,
      selection.contextLimit,
    );
    const models = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    models.registerProvider(model.provider, {
      api: model.api,
      baseUrl,
      models: [model],
      /** Resolve only the saved owner's credentials, including renewed OAuth grants and disconnects. */
      streamSimple: (selected, context, options) =>
        lazyStream(selected, async () => {
          // Each model request's attempts and responses are diagnosed on their own.
          promptDiagnostics()?.beginRequest();
          const current = await this.connections.access(
            ownerId,
            selection.provider,
          );
          const key = bearerToken(selection.provider, current.credential);
          const target = {
            ...selected,
            baseUrl: this.address(selection.provider, current.baseUrl),
          };
          /**
           * Do not invent authentication for keyless local servers or follow credential-bearing
           * redirects. Each attempt is timed for the owner's telemetry, without its contents.
           */
          const transport: typeof fetch = observeProviderRequests(
            (input, init) => {
              const headers = new Headers(init?.headers);
              if (!key) headers.delete("authorization");
              return providerFetch(this.fetcher)(input, { ...init, headers });
            },
            {
              ownerId,
              provider: selection.provider,
              model: selection.model,
            },
          );
          const speed = protocol && new SpeedRequest(protocol, requested);
          const { reasoning: _requested, ...streamOptions } =
            (speed ? speed.options(options) : options) ?? {};
          const effort = reportedEffort(selected, options?.reasoning);
          const requestOptions = {
            ...streamOptions,
            ...(effort ? { reasoning: effort } : {}),
            apiKey: key || "local",
            fetch: speed ? speed.fetch(transport) : transport,
          };
          // The provider's transport, chosen once in the model catalog, decides the protocol.
          const stream =
            target.api === "anthropic-messages"
              ? anthropicStream(
                  target as Model<"anthropic-messages">,
                  context,
                  requestOptions,
                )
              : target.api === "openai-responses"
                ? responsesStream(
                    { ...target, api: "openai-responses" },
                    context,
                    requestOptions,
                  )
                : completionsStream(
                    { ...target, api: "openai-completions" },
                    context,
                    requestOptions,
                  );
          return speed ? speed.record(stream) : stream;
        }),
    });
    // Pi checks availability before opening a session; request authentication is resolved above.
    await models.setRuntimeApiKey(model.provider, "owner-scoped-connection");
    return {
      models,
      model: {
        ...models.getModel(model.provider, model.id)!,
        resolution: model.resolution,
      },
      info: model.resolution,
    };
  }

  /** Official SDKs expect different base paths; only compatible servers accept a custom address. */
  private address(provider: ProviderId, configured: string | null): string {
    if (provider === "chatgpt") return "https://api.openai.com/v1";
    if (provider === "anthropic") return "https://api.anthropic.com";
    if (provider === "xai" || provider === "grok") return xaiApiAddress;
    return configured!;
  }
}
