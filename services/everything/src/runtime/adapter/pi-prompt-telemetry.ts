import {
  context,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
} from "@opentelemetry/api";
import type { AgentSession as PiSession } from "@earendil-works/pi-coding-agent";
import { speedReport } from "../model/speed-report.js";
import type { ModelResponseOutcome } from "./model-request-retry.js";
import type { ModelFailure } from "../../telemetry/model/model-failure.js";
import { classifyModelFailure } from "../../telemetry/service/model-failure-classifier.js";
import {
  PromptDiagnostics,
  withPromptDiagnostics,
} from "../../telemetry/service/prompt-diagnostics.js";
import {
  failTelemetrySpan,
  promptSource,
  recordTelemetryEvent,
  startTelemetrySpan,
  telemetryScope,
} from "../../telemetry/service/telemetry-recorder.js";
import {
  telemetryAttributes as attribute,
  telemetryEvents,
  telemetrySpans,
} from "../../telemetry/model/telemetry-attributes.js";
import type { TelemetryScope } from "../../telemetry/model/telemetry-scope.js";
import { telemetryStatuses } from "../../telemetry/model/telemetry-statuses.js";
import { safeIdentifier } from "../../telemetry/service/telemetry-redactor.js";
import { toolArgumentsPreview } from "../../telemetry/service/tool-arguments-preview.js";

/** An event a Pi session reports while it works. */
type PiSessionEvent = Parameters<Parameters<PiSession["subscribe"]>[0]>[0];

/** A message Pi records, of which only assistant responses are inspected. */
type PiMessage = PiSession["messages"][number];

/** Who a session belongs to; its own ID is added when it is known. */
export type PromptTelemetryScope = TelemetryScope & {
  readonly sessionKind: NonNullable<TelemetryScope["sessionKind"]>;
};

/** One running prompt's span, diagnostics, and open child spans. */
interface RunningPrompt {
  readonly span: Span;
  readonly context: Context;
  readonly diagnostics: PromptDiagnostics;
  readonly tools: Map<string, Span>;
  compaction: Span | undefined;
  readonly recorded: WeakSet<object>;
  /** A failed response has been diagnosed, and the span's status names its category. */
  diagnosed: boolean;
}

/**
 * Telemetry for one Pi session's prompts: a span per prompt, with child spans for tool calls and
 * context compaction, and durable events for model and compaction failures captured from Pi's own
 * messages before the session reduces them to a generic error. A tool call's span holds a bounded,
 * redacted preview of its arguments, read without changing them; prompts, the session's context,
 * responses, thinking, and tool results are not recorded. A failure's error text, which can quote
 * what was sent, and argument previews are exported only if the installation records them.
 */
export class PiPromptTelemetry {
  // ===========================================
  // State and construction
  // ===========================================

  private running: RunningPrompt | undefined;

  /** Record for the session `sessionId`, which belongs to `scope`. */
  constructor(
    private readonly scope: PromptTelemetryScope,
    private readonly sessionId: string,
  ) {}

  // ===========================================
  // Prompts
  // ===========================================

  /**
   * Run one prompt inside its span. A main-session prompt during the teammate's user turn joins the
   * turn's trace; other prompts, such as a background fork's, start a trace of their own linked to
   * what woke them.
   */
  async run<T>(work: () => Promise<T>): Promise<T> {
    let prompt: RunningPrompt;
    try {
      prompt = this.begin();
    } catch {
      // Telemetry never stops a prompt; this one runs unrecorded.
      return work();
    }
    this.running = prompt;
    try {
      return await context.with(
        withPromptDiagnostics(prompt.diagnostics, prompt.context),
        work,
      );
    } catch (error) {
      // The diagnosed failure's status explains the prompt better than the error reporting it.
      if (!prompt.diagnosed)
        failTelemetrySpan(
          prompt.span,
          error,
          error instanceof Error && error.name === "AbortError"
            ? "cancelled"
            : "failure",
        );
      throw error;
    } finally {
      try {
        for (const tool of prompt.tools.values()) tool.end();
        prompt.compaction?.end();
        prompt.span.end();
      } catch {
        // Ending spans never changes the prompt's outcome.
      }
      if (this.running === prompt) this.running = undefined;
    }
  }

  /**
   * Start the prompt's span and diagnostics, noting where its text came from when the code that
   * started it said, such as a user turn's message or one of its reminders.
   */
  private begin(): RunningPrompt {
    const enclosing = telemetryScope();
    const source = promptSource();
    const partOfTurn =
      this.scope.sessionKind === "main" &&
      enclosing?.ownerId === this.scope.ownerId &&
      enclosing.sessionId === this.sessionId &&
      !!enclosing.runId;
    const { span, context: promptContext } = startTelemetrySpan(
      telemetrySpans.prompt,
      {
        root: !partOfTurn,
        scope: { ...this.scope, sessionId: this.sessionId },
        attributes: {
          [attribute.type]: "turn",
          ...(source ? { [attribute.promptSource]: source } : {}),
        },
      },
    );
    return {
      span,
      context: promptContext,
      diagnostics: new PromptDiagnostics(),
      tools: new Map(),
      compaction: undefined,
      recorded: new WeakSet(),
      diagnosed: false,
    };
  }

  /**
   * Record a final failed or cancelled response the session events did not already report, with
   * what became of it.
   */
  settle(message: PiMessage | undefined, outcome?: ModelResponseOutcome): void {
    const prompt = this.running;
    try {
      if (prompt && message) this.recordResponse(prompt, message, outcome);
    } catch {
      // Recording never changes how the session reports the failure.
    }
  }

  // ===========================================
  // Session events
  // ===========================================

  /**
   * Follow tool calls, compaction, retries, and responses while a prompt runs; `outcome` says what
   * became of a response that failed or was stopped.
   */
  observe(event: PiSessionEvent, outcome?: ModelResponseOutcome): void {
    const prompt = this.running;
    if (!prompt) return;
    try {
      switch (event.type) {
        case "tool_execution_start":
          prompt.tools.get(event.toolCallId)?.end();
          prompt.tools.set(
            event.toolCallId,
            startTelemetrySpan(
              telemetrySpans.tool,
              {
                attributes: {
                  [attribute.type]: "tool",
                  // The model names the tool, so only a well-formed name is kept.
                  [attribute.tool]:
                    safeIdentifier(event.toolName, 128) ?? "unknown",
                  ...argumentAttributes(event.args),
                },
              },
              prompt.context,
            ).span,
          );
          break;
        case "tool_execution_end": {
          const tool = prompt.tools.get(event.toolCallId);
          prompt.tools.delete(event.toolCallId);
          if (tool && event.isError) {
            tool.setAttribute(attribute.outcome, "failure");
            tool.setStatus({ code: SpanStatusCode.ERROR });
          }
          tool?.end();
          break;
        }
        case "compaction_start":
          prompt.diagnostics.summaryRequest = undefined;
          prompt.diagnostics.compactionLength = undefined;
          prompt.compaction?.end();
          prompt.compaction = startTelemetrySpan(
            telemetrySpans.compaction,
            {
              attributes: {
                [attribute.type]: "turn",
                [attribute.reason]: event.reason,
              },
            },
            prompt.context,
          ).span;
          break;
        case "compaction_end":
          this.endCompaction(prompt, event);
          break;
        case "summarization_retry_scheduled":
          (prompt.compaction ?? prompt.span).addEvent("summarization.retry", {
            [attribute.attempt]: event.attempt,
            [attribute.attempts]: event.maxAttempts,
          });
          break;
        case "auto_retry_start":
          prompt.span.addEvent("retry.scheduled", {
            [attribute.attempt]: event.attempt,
            [attribute.attempts]: event.maxAttempts,
          });
          break;
        case "message_end":
          this.recordResponse(prompt, event.message, outcome);
          break;
      }
    } catch {
      // Observing never interferes with the session.
    }
  }

  // ===========================================
  // Recording
  // ===========================================

  /** End the compaction span and record a failed or cancelled compaction. */
  private endCompaction(
    prompt: RunningPrompt,
    event: Extract<PiSessionEvent, { type: "compaction_end" }>,
  ): void {
    const span = prompt.compaction;
    prompt.compaction = undefined;
    const length = prompt.diagnostics.compactionLength;
    const request = prompt.diagnostics.summaryRequest;
    const truncated = length !== undefined && length === request;
    const observed =
      event.errorMessage || event.aborted ? request : (length ?? request);
    prompt.diagnostics.compactionLength = undefined;
    prompt.diagnostics.summaryRequest = undefined;
    const limits = {
      ...(observed?.effort && { [attribute.effort]: observed.effort }),
      ...(observed?.maxOutputTokens && {
        [attribute.maxOutputTokens]: observed.maxOutputTokens,
      }),
    };
    span?.setAttributes(limits);
    const attributes = {
      ...limits,
      [attribute.reason]: event.reason,
      [attribute.willRetry]: event.willRetry,
    };
    if (event.aborted) {
      span?.setAttribute(attribute.outcome, "cancelled");
      recordTelemetryEvent(
        {
          name: telemetryEvents.compactionCancelled,
          title: "Context compaction stopped",
          type: "turn",
          severity: "info",
          outcome: "cancelled",
          attributes,
        },
        span ? withSpan(prompt.context, span) : prompt.context,
      );
    } else if (event.errorMessage) {
      const failure: ModelFailure = truncated
        ? {
            category: "compaction_output_limit",
            retryable: false,
            message: telemetryStatuses.compactionLength,
          }
        : classifyModelFailure({
            stopReason: "error",
            errorMessage: event.errorMessage,
            ...(request &&
              prompt.diagnostics.lastResponse && {
                lastResponse: prompt.diagnostics.lastResponse,
              }),
          });
      const status = truncated
        ? telemetryStatuses.compactionLength
        : telemetryStatuses.compactionFailed;
      span?.setStatus({
        code: SpanStatusCode.ERROR,
        message: status,
      });
      span?.setAttribute(attribute.outcome, "failure");
      // Summary requests can quote the entire source. Keep only fixed text for observed requests.
      const message = request ? status : failure.message;
      if (message) span?.setAttribute(attribute.message, message);
      recordTelemetryEvent(
        {
          name: telemetryEvents.compactionFailed,
          title: status,
          type: "turn",
          severity: "error",
          outcome: "failure",
          category: failure.category,
          ...(failure.code ? { code: failure.code } : {}),
          ...(failure.httpStatus !== undefined
            ? { httpStatus: failure.httpStatus }
            : {}),
          ...(message ? { message } : {}),
          attributes,
        },
        span ? withSpan(prompt.context, span) : prompt.context,
      );
    }
    span?.end();
  }

  /**
   * Record a model response that ended in an error or was cancelled, once. A failure whose request
   * is sent again is a warning that leaves the prompt's status to a later attempt; a request its
   * prompt's stop aborted is a cancellation, whatever error it ended with.
   */
  private recordResponse(
    prompt: RunningPrompt,
    message: PiMessage,
    outcome: ModelResponseOutcome | undefined,
  ): void {
    if (
      message.role !== "assistant" ||
      (message.stopReason !== "error" && message.stopReason !== "aborted") ||
      prompt.recorded.has(message)
    )
      return;
    prompt.recorded.add(message);
    const speed = speedReport(message);
    const failure = classifyModelFailure({
      stopReason: outcome?.stopped ? "aborted" : message.stopReason,
      ...(message.errorMessage ? { errorMessage: message.errorMessage } : {}),
      ...(prompt.diagnostics.lastResponse
        ? { lastResponse: prompt.diagnostics.lastResponse }
        : {}),
      ...(speed?.failure
        ? {
            speedFailure: speed.failure,
            ...(speed.requested !== "standard"
              ? { speed: speed.requested }
              : {}),
          }
        : {}),
    });
    const cancelled = failure.category === "cancelled";
    const retried = !cancelled && outcome?.willRetry === true;
    if (!cancelled && !retried) {
      prompt.diagnosed = true;
      prompt.span.setStatus({
        code: SpanStatusCode.ERROR,
        message: telemetryStatuses.modelFailed(failure.category),
      });
    }
    recordTelemetryEvent(
      {
        name: cancelled
          ? telemetryEvents.modelCancelled
          : telemetryEvents.modelFailed,
        title: cancelled ? "Model request stopped" : "Model request failed",
        type: "model",
        severity: cancelled ? "info" : retried ? "warning" : "error",
        outcome: cancelled ? "cancelled" : "failure",
        category: failure.category,
        retryable: failure.retryable,
        ...(failure.code ? { code: failure.code } : {}),
        ...(failure.message ? { message: failure.message } : {}),
        ...(failure.httpStatus !== undefined
          ? { httpStatus: failure.httpStatus }
          : {}),
        ...(failure.requestId ? { requestId: failure.requestId } : {}),
        attributes: {
          [attribute.api]: message.api,
          [attribute.stopReason]: message.stopReason,
          // HTTP attempts of this request, which its provider's SDK may have retried itself.
          [attribute.attempts]: prompt.diagnostics.attempts,
          // Which attempt of the model request this was, and whether the request is sent again.
          ...(outcome
            ? {
                [attribute.attempt]: outcome.attempt,
                [attribute.willRetry]: outcome.willRetry,
              }
            : {}),
          ...(speed ? { [attribute.speed]: speed.requested } : {}),
          ...(prompt.diagnostics.lastResponse?.retryAfter
            ? {
                [attribute.retryAfter]:
                  prompt.diagnostics.lastResponse.retryAfter,
              }
            : {}),
        },
      },
      prompt.context,
    );
  }
}

/** A context whose active span is `span`, keeping the prompt's scope. */
function withSpan(current: Context, span: Span): Context {
  return trace.setSpan(current, span);
}

/**
 * A tool call's arguments as span attributes: a bounded, redacted preview built without changing
 * them, since the same object is what the tool runs with.
 */
function argumentAttributes(args: unknown): Attributes {
  const preview = toolArgumentsPreview(args);
  return {
    [attribute.toolArguments]: preview.text,
    [attribute.toolArgumentsTruncated]: preview.truncated,
  };
}
