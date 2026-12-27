import {
  listeningHeartbeatMs,
  type ListeningTarget,
} from "@everything/conversation-contracts/readback";
import type { ReadbackClient } from "../interface/readback-client.js";

const deadlineMs = 4000;

/** One gesture, one reservation. The player's lifetime ends the heartbeat and all in-flight work. */
export class ListeningSession {
  private id: string | undefined;
  private timer: ReturnType<typeof setTimeout>;
  private release!: () => void;
  readonly ready = new Promise<void>((resolve) => {
    this.release = resolve;
  });

  /** Bound the whole setup including a slow baseline or lock. A written send can always proceed. */
  constructor(
    private readonly client: Pick<
      ReadbackClient,
      "reserve" | "renew" | "revoke"
    >,
    private readonly signal: AbortSignal,
    private readonly failed: () => void,
  ) {
    this.timer = setTimeout(failed, deadlineMs);
  }

  /** Called only once the tab holds the output lock and has a fresh message cursor. */
  async activate(target: ListeningTarget): Promise<void> {
    try {
      const id = await this.client.reserve(target, this.signal);
      if (this.signal.aborted) return void this.revoke(id);
      this.id = id;
      await this.beat(id);
    } catch {
      if (!this.signal.aborted) this.failed();
    }
  }

  /** Abort of the player precedes this call. Never let a cancelled setup hold up a written turn. */
  close(): Promise<void> {
    clearTimeout(this.timer);
    this.release();
    return this.id ? this.revoke(this.id) : Promise.resolve();
  }

  /** No overlap or automatic reactivation. Failure ends the local session and reports a notice. */
  private async beat(id: string): Promise<void> {
    if (this.signal.aborted) return;
    try {
      await this.client.renew(id, this.signal);
      if (this.signal.aborted) return;
      this.release();
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = setTimeout(this.failed, deadlineMs);
        void this.beat(id);
      }, listeningHeartbeatMs);
    } catch {
      if (!this.signal.aborted) this.failed();
    }
  }

  /** The cancellation signal is already spent. Use an independent short deadline for DELETE. */
  private async revoke(id: string): Promise<void> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.client.revoke(id, controller.signal),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve();
          }, 1_000);
        }),
      ]);
    } catch {
      // A closed page or offline browser relies on expiry.
    } finally {
      clearTimeout(timer);
    }
  }
}
