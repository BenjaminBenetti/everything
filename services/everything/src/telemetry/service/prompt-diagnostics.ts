import { inferenceEfforts } from "@everything/provider-contracts/inference";
import { context, createContextKey, type Context } from "@opentelemetry/api";
import type { ProviderResponseRecord } from "../model/model-failure.js";

/** The effort value from a known transport, or the provider default when Pi omitted the field. */
export function isSummaryEffort(value: unknown): value is string {
  return (
    value === "none" ||
    value === "provider_default" ||
    inferenceEfforts.some((level) => level === value)
  );
}

/** Transport fields safe to keep on a compaction span or event. */
interface SummaryRequestLimits {
  effort?: string;
  maxOutputTokens?: number;
}

/** Read only known scalar request options from Pi's final Responses, Completions or Messages payload. */
export function summaryRequestLimits(payload: unknown): SummaryRequestLimits {
  if (!payload || typeof payload !== "object") return {};
  const body = payload as {
    reasoning?: { effort?: unknown };
    reasoning_effort?: unknown;
    output_config?: { effort?: unknown };
    max_output_tokens?: unknown;
    max_completion_tokens?: unknown;
    max_tokens?: unknown;
  };
  const effort =
    body.reasoning?.effort ??
    body.reasoning_effort ??
    body.output_config?.effort;
  const cap =
    body.max_output_tokens ?? body.max_completion_tokens ?? body.max_tokens;
  return {
    ...(effort === undefined
      ? { effort: "provider_default" }
      : isSummaryEffort(effort)
        ? { effort }
        : {}),
    ...(typeof cap === "number" && Number.isSafeInteger(cap) && cap > 0
      ? { maxOutputTokens: cap }
      : {}),
  };
}

/** Where a prompt's provider responses are collected in OpenTelemetry's context. */
const diagnosticsKey = createContextKey(
  "everything.telemetry.prompt-diagnostics",
);

/**
 * What the provider answered during one model prompt, so a failure the model runtime later reduces
 * to a generic error can still be explained with the status, provider code, request ID, and number
 * of attempts of the request that failed. Holds no request or response content.
 */
export class PromptDiagnostics {
  // ===========================================
  // State
  // ===========================================

  /** Facts about the most recent native or chunk request and the most recent one truncated by the provider. */
  summaryRequest: SummaryRequestLimits | undefined;
  compactionLength: SummaryRequestLimits | undefined;

  private attemptCount = 0;
  private current: ProviderAttempt | undefined;
  private response: ProviderResponseRecord | undefined;

  // ===========================================
  // Recording
  // ===========================================

  /** A new model request is starting; its SDK may retry, each retry being another attempt. */
  beginRequest(): void {
    this.attemptCount = 0;
    this.current = undefined;
    this.response = undefined;
  }

  /**
   * Start the next HTTP attempt of the current request. An earlier attempt's response no longer
   * explains the request, so a failure before this attempt receives a response is diagnosed from
   * the failure itself; each attempt's own span keeps its response.
   */
  nextAttempt(): ProviderAttempt {
    this.current = { number: ++this.attemptCount };
    this.response = undefined;
    return this.current;
  }

  /**
   * Keep `attempt`'s response if it is still the latest attempt. Responses are read
   * asynchronously, so one that arrives after a later attempt or request has started is ignored.
   */
  record(attempt: ProviderAttempt, response: ProviderResponseRecord): void {
    if (attempt === this.current) this.response = response;
  }

  // ===========================================
  // Reading
  // ===========================================

  /** HTTP attempts the current request has made. */
  get attempts(): number {
    return this.attemptCount;
  }

  /** The response to the current request's latest attempt, if that attempt received one. */
  get lastResponse(): ProviderResponseRecord | undefined {
    return this.response;
  }
}

/** One HTTP attempt of a model request, numbered from 1. */
export interface ProviderAttempt {
  readonly number: number;
}

/** A context whose provider requests report to `diagnostics`. */
export function withPromptDiagnostics(
  diagnostics: PromptDiagnostics,
  current: Context = context.active(),
): Context {
  return current.setValue(diagnosticsKey, diagnostics);
}

/** The diagnostics of the prompt the current work belongs to, if any. */
export function promptDiagnostics(
  current: Context = context.active(),
): PromptDiagnostics | undefined {
  return current.getValue(diagnosticsKey) as PromptDiagnostics | undefined;
}
