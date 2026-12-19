import type { MessageScope } from "./message-repository.js";

/** Coordinate the visible conversation and the model's private main history under the teammate lock. */
export interface MainThreadReset {
  /** Release the idle runtime only after checking the stored history, session identity and queued jobs. */
  reset(
    scope: MessageScope,
    lastMessageId: string | null,
    release: (sessionId?: string) => Promise<void>,
  ): Promise<void>;
  /** Resolve an interrupted reset before a cold session can load any previous context. */
  recover(scope: MessageScope): Promise<void>;
}
