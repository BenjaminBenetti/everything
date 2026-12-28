import {
  readbackLimits,
  type ReadbackMessage,
} from "@everything/conversation-contracts/readback";
import {
  ReadbackChangedError,
  ReadbackLimitError,
  ReadbackTextError,
} from "../error/readback-errors.js";
import type { RewrittenActions } from "../interface/action-rewriter.js";

/** The only private text retained between requests is the bounded set of accepted replacements. */
interface Decision {
  readonly agentId: string;
  readonly fingerprint: string;
  readonly directActions: boolean;
  readonly rewrite: RewrittenActions | undefined;
}

interface Continuation {
  readonly key: string;
  readonly next: number;
  readonly decision: Decision;
  readonly listener: AbortSignal | undefined;
  discard(): void;
}

/** A single just-in-time player can have at most one unfinished reply per owner. */
export class ReadbackParts {
  private readonly pending = new Map<string, Continuation>();

  /** Consume exactly the next part. A lost continuation never starts another model request. */
  take(
    ownerId: string,
    request: ReadbackMessage,
    listener?: AbortSignal,
  ): Decision | undefined {
    if (
      !Number.isInteger(request.part) ||
      request.part < 0 ||
      request.part >= readbackLimits.parts
    )
      throw new ReadbackTextError();
    const previous = this.pending.get(ownerId);
    if (request.part === 0) {
      if (previous?.key === this.key(request)) throw new ReadbackLimitError();
      previous?.discard();
      return;
    }
    if (
      !previous ||
      previous.key !== this.key(request) ||
      previous.next !== request.part
    )
      throw new ReadbackTextError();
    previous.discard();
    if (previous.listener !== listener) throw new ReadbackChangedError();
    return previous.decision;
  }

  /** Keep a decision only after a part succeeds, for at most one six-minute part plus a pause. */
  keep(
    ownerId: string,
    request: ReadbackMessage,
    decision: Decision,
    listener?: AbortSignal,
  ): void {
    if (this.pending.size >= 64) this.pending.values().next().value!.discard();
    const discard = () => {
      clearTimeout(timer);
      listener?.removeEventListener("abort", discard);
      this.pending.delete(ownerId);
    };
    const timer = setTimeout(discard, 7 * 60_000).unref();
    listener?.addEventListener("abort", discard, { once: true });
    this.pending.set(ownerId, {
      key: this.key(request),
      next: request.part + 1,
      decision,
      listener,
      discard,
    });
  }

  /** Forget a saved decision even when the voice is removed between two requests. */
  changed(ownerId: string, agentId: string): void {
    const previous = this.pending.get(ownerId);
    if (previous?.decision.agentId === agentId) previous.discard();
  }

  /** Storage replacement invalidates every publication. */
  clear(): void {
    for (const entry of this.pending.values()) entry.discard();
  }

  private key(request: ReadbackMessage): string {
    return JSON.stringify([
      "agentId" in request ? "direct" : "channel",
      ("agentId" in request
        ? request.agentId
        : request.channelId
      ).toLowerCase(),
      request.messageId.toLowerCase(),
      request.revision,
    ]);
  }
}
