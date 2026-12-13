import {
  getSupportedThinkingLevels,
  InMemoryCredentialStore,
  lazyStream,
  type Api,
  type Model,
  type ProviderStreams,
  type ThinkingLevel,
} from "@earendil-works/pi-ai";
import { streamSimple as anthropicStream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as responsesStream } from "@earendil-works/pi-ai/api/openai-responses";
import { streamSimple as completionsStream } from "@earendil-works/pi-ai/api/openai-completions";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  inferenceEfforts,
  type InferenceSelection,
} from "@everything/provider-contracts/inference";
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
import { PiCompaction } from "./pi-compaction.js";
import { SpeedRequest } from "./speed-request.js";
import { observeProviderRequests } from "../../telemetry/adapter/provider-request-telemetry.js";
import { promptDiagnostics } from "../../telemetry/service/prompt-diagnostics.js";

/**
 * Use the requested effort when the model offers it. Only compaction can substitute a lower
 * offered level. Other callers include background update summaries with their own effort policy.
 */
function requestEffort(
  model: Model<Api>,
  effort: ThinkingLevel | undefined,
  compacting: boolean,
): ThinkingLevel | undefined {
  if (!effort) return undefined;
  const offered = getSupportedThinkingLevels(model);
  if (!compacting) return offered.includes(effort) ? effort : undefined;

  // Pi represents Off and provider-default by omitting reasoning. Its transports apply the
  // advertised Off mapping when present. Passing an unsupported level could clamp back up to High.
  const ceiling = Math.min(
    inferenceEfforts.indexOf(effort),
    inferenceEfforts.indexOf("medium"),
  );
  return inferenceEfforts.findLast(
    (level, index): level is ThinkingLevel =>
      level !== "off" && index <= ceiling && offered.includes(level),
  );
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
    // Pi 1.1.0 passes the session_before_compact signal to the history and split-turn prefix
    // requests, including retries. Other sessions sharing this runtime have their own signals.
    const compactions = new WeakMap<AbortSignal, PiCompaction>();
    /** Resolve only the saved owner's credentials, including renewed OAuth grants and disconnects. */
    const request: ProviderStreams["streamSimple"] = (
      selected,
      context,
      options,
    ) =>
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
        const compacting =
          options?.signal !== undefined && compactions.has(options.signal);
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
          !compacting,
        );
        const speed = protocol && new SpeedRequest(protocol, requested);
        const { reasoning, ...streamOptions } =
          (speed ? speed.options(options) : options) ?? {};
        const effort = requestEffort(selected, reasoning, compacting);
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
      });
    models.registerProvider(model.provider, {
      api: model.api,
      baseUrl,
      models: [model],
      streamSimple(selected, context, options) {
        const compaction = options?.signal && compactions.get(options.signal);
        return compaction && options
          ? compaction.stream(request, selected, context, options)
          : request(selected, context, options);
      },
    });
    // Pi checks availability before opening a session; request authentication is resolved above.
    await models.setRuntimeApiKey(model.provider, "owner-scoped-connection");
    return {
      compactionExtension(pi) {
        pi.on(
          "session_before_compact",
          ({ preparation, signal, customInstructions }) => {
            compactions.set(
              signal,
              new PiCompaction(preparation, signal, customInstructions),
            );
          },
        );
      },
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
