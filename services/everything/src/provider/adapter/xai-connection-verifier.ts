import OpenAI from "openai";
import type {
  ConnectionVerifier,
  VerificationInput,
} from "../interface/connection-verifier.js";
import {
  ProviderVerificationError,
  verificationFailure,
} from "../error/provider-errors.js";
import { xaiApiAddress } from "../model/xai-api.js";
import { bearerToken } from "../model/bearer-token.js";
import { providerFetch } from "./provider-fetch.js";
import { xaiTextOutput } from "./advertised-text-output.js";

// Grok models reason before answering and most can't turn reasoning off, so leave room for it
// while bounding the check's cost.
const checkTokenLimit = 2048;
const checkTimeoutMs = 30_000;

/** The connections served by the xAI API: an API key, or a signed-in Grok plan. */
export type XaiProviderId = "xai" | "grok";

/** How a check describes each connection's credential and what the owner can change. */
const guidance: Readonly<
  Record<
    XaiProviderId,
    {
      readonly rejected: (status: number) => string;
      readonly noModels: string;
      readonly retry: string;
      readonly slow: string;
    }
  >
> = {
  xai: {
    rejected: (status) =>
      `xAI rejected this API key (HTTP ${status}). Check the key, or create a new one in the xAI Console.`,
    noModels:
      "No Grok text models are available for this API key. Check the key's model access in the xAI Console.",
    retry: "Try again, or choose another model under Advanced settings.",
    slow: "Try again shortly, or choose a faster model under Advanced settings.",
  },
  grok: {
    rejected: (status) =>
      `xAI rejected this Grok sign-in (HTTP ${status}). Sign in again, and check that your SuperGrok or X Premium plan is active.`,
    noModels:
      "No Grok text models are available with this sign-in. Check that your SuperGrok or X Premium plan is active.",
    retry: "Try again shortly.",
    slow: "Try again shortly.",
  },
};

/** Verify an xAI API key or Grok sign-in with a real Grok answer over the Responses API teammates use. */
export class XaiConnectionVerifier implements ConnectionVerifier {
  // ===========================================
  // Construction
  // ===========================================

  /** Allow transport substitution in tests while keeping the credential confined to the xAI API. */
  constructor(
    private readonly provider: XaiProviderId = "xai",
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  // ===========================================
  // Verification
  // ===========================================

  /**
   * Check the model the owner supplied or last verified, or else the first model the credential's
   * language-model list offers that writes text. Listing first reports a rejected credential as
   * one, since a failed check can't say whether its credential or its request was refused. A
   * model's name is never read as a sign of its size or cost.
   */
  async verify({ credential, model }: VerificationInput): Promise<string> {
    try {
      const client = new OpenAI({
        apiKey: bearerToken(this.provider, credential),
        baseURL: xaiApiAddress,
        maxRetries: 0,
        timeout: checkTimeoutMs,
        fetch: providerFetch(this.fetcher),
      });
      const listed = await this.textModels(client);
      model ??= listed[0] ?? null;
      if (!model)
        throw new ProviderVerificationError(guidance[this.provider].noModels);
      const result = await client.responses.create({
        model,
        input: [{ role: "user", content: "Reply with OK." }],
        max_output_tokens: checkTokenLimit,
        store: false,
      });
      this.requireText(result);
      return model;
    } catch (error) {
      if (error instanceof OpenAI.APIConnectionTimeoutError)
        throw new ProviderVerificationError(
          `xAI did not answer within ${checkTimeoutMs / 1000} seconds. ${guidance[this.provider].slow}`,
        );
      if (error instanceof OpenAI.APIConnectionError)
        throw new ProviderVerificationError(
          "Everything could not connect to the xAI API. Check that this installation can reach api.x.ai.",
        );
      throw verificationFailure(error);
    }
  }

  // ===========================================
  // Model list
  // ===========================================

  /**
   * The IDs of the credential's language models that the list doesn't describe as unable to write
   * text. xAI answers an incorrect API key with HTTP 400 as well as 401, so either one here, where
   * the request carries nothing but the credential, means the credential was rejected.
   */
  private async textModels(client: OpenAI): Promise<string[]> {
    let listed: unknown;
    try {
      listed = (
        await client.get<{ models?: unknown } | null>("/language-models")
      )?.models;
    } catch (error) {
      const status = (error as { status?: unknown } | null)?.status;
      if (status === 400 || status === 401)
        throw new ProviderVerificationError(
          guidance[this.provider].rejected(status),
        );
      throw error;
    }
    if (!Array.isArray(listed))
      throw new ProviderVerificationError(
        "xAI returned an unexpected model list. Try again later.",
      );
    return listed
      .filter(
        (item) => typeof item?.id === "string" && xaiTextOutput(item) !== false,
      )
      .map((item: { id: string }) => item.id);
  }

  // ===========================================
  // Response validation
  // ===========================================

  /**
   * Require answer text from a completed response, or one cut off at the output limit, explaining
   * any other outcome without exposing generated text, reasoning, or upstream errors.
   */
  private requireText(result: OpenAI.Responses.Response): void {
    const truncated =
      result?.status === "incomplete" &&
      result.incomplete_details?.reason === "max_output_tokens";
    if ((result?.status === "completed" || truncated) && answer(result).trim())
      return;
    if (truncated)
      throw new ProviderVerificationError(
        `The model was still reasoning when it reached the check's limit of ${checkTokenLimit} tokens. ${guidance[this.provider].retry}`,
      );
    if (result?.status === "incomplete")
      throw new ProviderVerificationError(
        "The model stopped before answering the connection test. Check its content settings or try another model.",
      );
    throw new ProviderVerificationError(
      `xAI did not return a text answer to the connection test. ${guidance[this.provider].retry}`,
    );
  }
}

/**
 * The text of a response's messages. The SDK's `output_text` is filled in only for payloads that
 * name their object type, so it is read from the output items instead.
 */
function answer(result: OpenAI.Responses.Response): string {
  return (Array.isArray(result.output) ? result.output : [])
    .flatMap((item) =>
      item?.type === "message" && Array.isArray(item.content)
        ? item.content
        : [],
    )
    .map((part) =>
      part?.type === "output_text" && typeof part.text === "string"
        ? part.text
        : "",
    )
    .join("");
}
