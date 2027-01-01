import { context } from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";
import pRetry from "p-retry";
import { ApplicationError } from "@everything/errors";
import {
  readbackLimits,
  type GrokVoice,
  type ReadbackProvider,
  type VoiceSelection,
} from "@everything/conversation-contracts/readback";
import { providerFetch } from "../../provider/adapter/provider-fetch.js";
import type { ProviderAccess } from "../../provider/interface/provider-access.js";
import { bearerToken } from "../../provider/model/bearer-token.js";
import { xaiApiAddress } from "../../provider/model/xai-api.js";
import {
  ReadbackConnectionError,
  ReadbackLimitError,
  SpeechAccessError,
  SpeechUnavailableError,
  VoiceUnavailableError,
  ReadbackTextError,
} from "../error/readback-errors.js";
import type { GrokSpeech } from "../interface/grok-speech.js";
import { validMp3 } from "../model/mp3.js";
import { voiceIdPattern } from "../model/readback.js";

const previewText = "Hi! This is how your teammate’s replies will sound.";
const catalogBytes = 256 * 1024;
const voiceId = new RegExp(voiceIdPattern);

// ===========================================
// Provider failures
// ===========================================

/** Only failures marked at the transport boundary can repeat a provider request. */
class TemporaryFailure extends Error {
  constructor(
    readonly failure: ApplicationError = new SpeechUnavailableError(),
    readonly retryAfterMs = 0,
  ) {
    super();
  }
}

const networkCodes = new Set([
  "EAI_AGAIN",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "ERR_STREAM_PREMATURE_CLOSE",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_RES_CONTENT_LENGTH_MISMATCH",
  "UND_ERR_SOCKET",
]);

/** Node fetch also wraps redirects and certificate failures in a TypeError. Respect its cause. */
function transportFailure(error: unknown, reading = false): never {
  if (!(error instanceof Error) || error.name === "AbortError") throw error;
  const { code, name } = (error.cause ?? error) as NodeJS.ErrnoException;
  if (
    name === "TimeoutError" ||
    name === "NetworkError" ||
    (code && networkCodes.has(code))
  )
    throw new TemporaryFailure();
  if (code || error.cause) throw error;
  // A rejected read signals an interrupted stream. Parsing and validation happen separately.
  if (
    reading ||
    (error instanceof TypeError &&
      ["fetch failed", "Failed to fetch"].includes(error.message))
  )
    throw new TemporaryFailure();
  throw error;
}

/** Honor both delay seconds and HTTP dates. An invalid hint cannot authorize an early retry. */
function retryAfterMs(headers: Headers): number {
  const value = headers.get("retry-after");
  if (value === null) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  return value.includes(":") ? Date.parse(value) - Date.now() : Infinity;
}

/** Never read provider error bodies. Local limits and pre-send failures stay outside this mapping. */
function refused(response: Response, speech: boolean): Error {
  const { status } = response;
  if (status === 401) return new ReadbackConnectionError();
  if (status === 402 || status === 403 || (!speech && status === 404))
    return new SpeechAccessError();
  if (speech && [400, 404, 422].includes(status))
    return new VoiceUnavailableError();
  const failure =
    status === 429 ? new ReadbackLimitError() : new SpeechUnavailableError();
  if (
    status === 408 ||
    status === 429 ||
    (status >= 500 &&
      status < 600 &&
      ![501, 505, 506, 508, 510, 511].includes(status))
  )
    return new TemporaryFailure(failure, retryAfterMs(response.headers));
  return failure;
}

// ===========================================
// Response validation
// ===========================================

/** Never forward control characters, direction overrides or arbitrary catalog metadata to the UI. */
function label(value: unknown, limit: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= limit &&
    !!value.trim() &&
    !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(
      value,
    )
  );
}

/** Reject ambiguous catalogs rather than choosing one of two voices with the same identifier. */
function catalog(data: Buffer): GrokVoice[] {
  const result: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(data),
  );
  const entries = (result as { voices?: unknown } | null)?.voices;
  if (!Array.isArray(entries) || entries.length > readbackLimits.voices)
    throw new SpeechUnavailableError();
  const ids = new Set<string>();
  return entries.map((entry: unknown) => {
    const {
      voice_id: id,
      name,
      language = null,
    } = (entry ?? {}) as Record<string, unknown>;
    if (
      typeof id !== "string" ||
      !voiceId.test(id) ||
      ids.has(id) ||
      !label(name, readbackLimits.voiceName) ||
      (language !== null && !label(language, readbackLimits.language))
    )
      throw new SpeechUnavailableError();
    ids.add(id);
    return { id, name: name.trim(), language: language?.trim() ?? null };
  });
}

/** Enforce the actual byte count even for chunked or misleading responses, cancelling on every failure. */
async function boundedBody(
  response: Response,
  speech: boolean,
  limit: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const reader = response.body?.getReader();
  const cancel = () => void reader?.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    if (response.redirected) throw new SpeechUnavailableError();
    if (response.status !== 200) throw refused(response, speech);
    const type = response.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase();
    const length = response.headers.get("content-length");
    if (
      !reader ||
      (speech
        ? type !== "audio/mpeg" && type !== "audio/mp3"
        : type !== "application/json") ||
      (length !== null && (!/^\d+$/.test(length) || Number(length) > limit))
    )
      throw new SpeechUnavailableError();
    const expected =
      length !== null && !response.headers.has("content-encoding")
        ? Number(length)
        : undefined;
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader
        .read()
        .catch((error: unknown) => transportFailure(error, true));
      signal.throwIfAborted();
      if (done) break;
      total += value.byteLength;
      if (total > (expected ?? limit) || chunks.length >= 16384)
        throw new SpeechUnavailableError();
      chunks.push(value);
    }
    if (expected !== undefined && total < expected)
      throw new TemporaryFailure();
    return Buffer.concat(chunks, total);
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

/** One selected connection, trusted origin and retry budget per list, preview or reply part. */
export class HttpGrokSpeech implements GrokSpeech {
  private readonly send: typeof fetch;
  private readonly pending = new Set<Promise<void>>();

  /** Tests supply synthetic fetch responses under the same redirect and timeout policy. */
  constructor(
    private readonly access: ProviderAccess,
    fetcher: typeof fetch = fetch,
    private readonly timeoutMs = 45_000,
  ) {
    const send = providerFetch(fetcher);
    this.send = (input, init) => send(input, init).catch(transportFailure);
  }

  // ===========================================
  // Catalog and synthesis
  // ===========================================

  /** Admission is parked first. A timed-out caller can still have a credential rotation finishing. */
  async drain(): Promise<void> {
    await Promise.all(this.pending);
  }

  /** Listing makes no synthesis or usage-check request. */
  voices(
    ownerId: string,
    provider: ReadbackProvider,
    signal: AbortSignal,
  ): Promise<GrokVoice[]> {
    return this.connected(ownerId, provider, signal, async (token, deadline) =>
      this.list(token, deadline),
    );
  }

  /** Keep the validated voice and prepared text for retries. Recheck publication before every POST. */
  speak(
    ownerId: string,
    selection: VoiceSelection,
    text: string | undefined,
    signal: AbortSignal,
    beforeSend?: () => Promise<void>,
  ) {
    const { provider, voiceId: id } = selection;
    const preview = text === undefined;
    let prepared: { voiceName: string; body: string } | undefined;
    return this.connected(
      ownerId,
      provider,
      signal,
      async (token, deadline) => {
        if (!prepared) {
          if (
            !preview &&
            (!text.trim() ||
              Array.from(text).length > readbackLimits.partLength)
          )
            throw new ReadbackTextError();
          if (!voiceId.test(id)) throw new VoiceUnavailableError();
          const voices = await this.list(token, deadline);
          const voice = voices.find((item) => item.id === id);
          if (!voice) throw new VoiceUnavailableError();
          prepared = {
            voiceName: voice.name,
            body: JSON.stringify({
              text: text ?? previewText,
              language: "auto",
              voice_id: voice.id,
            }),
          };
        }
        deadline.throwIfAborted();
        await beforeSend?.();
        deadline.throwIfAborted();
        const response = await this.send(xaiApiAddress + "/tts", {
          method: "POST",
          headers: {
            authorization: "Bearer " + token,
            "content-type": "application/json",
            accept: "audio/mpeg",
          },
          body: prepared.body,
          signal: deadline,
        });
        const audio = await boundedBody(
          response,
          true,
          preview ? readbackLimits.previewBytes : readbackLimits.audioBytes,
          deadline,
        );
        if (!validMp3(audio, preview ? 30 : 360))
          throw new SpeechUnavailableError();
        return { audio, voiceName: prepared.voiceName };
      },
    );
  }

  // ===========================================
  // Credential and transport boundary
  // ===========================================

  /** The upstream address is never taken from a request, model or saved base URL. */
  private async list(token: string, signal: AbortSignal): Promise<GrokVoice[]> {
    signal.throwIfAborted();
    const response = await this.send(xaiApiAddress + "/tts/voices", {
      method: "GET",
      headers: { authorization: "Bearer " + token, accept: "application/json" },
      signal,
    });
    return catalog(await boundedBody(response, false, catalogBytes, signal));
  }

  /** Keep provider calls out of request tracing, even when content diagnostics are enabled. */
  private connected<T>(
    ownerId: string,
    provider: ReadbackProvider,
    signal: AbortSignal,
    work: (token: string, deadline: AbortSignal) => Promise<T>,
  ): Promise<T> {
    return context.with(suppressTracing(context.active()), async () => {
      if (provider !== "grok" && provider !== "xai")
        throw new ReadbackConnectionError();
      // Include late completions in the bound of eight lists plus four syntheses.
      if (this.pending.size >= 12) throw new ReadbackLimitError();
      const deadline = AbortSignal.any([
        signal,
        AbortSignal.timeout(this.timeoutMs),
      ]);
      // ProviderAccess can be waiting on a credential rotation and has no cancellation parameter.
      let abort!: () => void;
      const interrupted = new Promise<never>((_, reject) => {
        abort = () => reject(new SpeechUnavailableError());
      });
      deadline.addEventListener("abort", abort, { once: true });
      try {
        deadline.throwIfAborted();
        const operation = this.access
          .access(ownerId, provider)
          .catch(() => {
            throw new ReadbackConnectionError();
          })
          .then(({ credential }) => {
            deadline.throwIfAborted();
            const token = bearerToken(provider, credential);
            if (!token || /[\s\x00-\x1f\x7f]/.test(token))
              throw new ReadbackConnectionError();
            return pRetry(() => work(token, deadline), {
              retries: 2,
              minTimeout: 1000,
              factor: 3,
              randomize: false,
              signal: deadline,
              shouldRetry: ({ error, retryDelay }) =>
                error instanceof TemporaryFailure &&
                error.retryAfterMs <= retryDelay,
            });
          });
        // Track only completion, never the token, message or audio result.
        const release = (): void => {
          this.pending.delete(done);
        };
        const done = operation.then(release, release);
        this.pending.add(done);
        return await Promise.race([operation, interrupted]);
      } catch (error) {
        if (error instanceof TemporaryFailure) throw error.failure;
        if (error instanceof ApplicationError) throw error;
        throw new SpeechUnavailableError();
      } finally {
        deadline.removeEventListener("abort", abort);
      }
    });
  }
}
