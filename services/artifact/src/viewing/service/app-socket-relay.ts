import type { FastifyBaseLogger } from "fastify";
import { WebSocket, type RawData } from "ws";
import {
  appMessageOverhead,
  appSocketCloseTimeout,
  appSocketHighWater,
  appSocketLowWater,
  appSocketPingInterval,
  appSocketRecheckInterval,
} from "../config/app-sockets.js";
import { SecretMatcher } from "./secret-matcher.js";

/** Close codes the host itself sends to a viewer. */
export const hostCloseCodes = {
  /** The other side went away, or the host is shutting down. */
  goingAway: 1001,
  /** The viewer's access ended, or the app's output would have exposed one of its credentials. */
  policy: 1008,
  /** The host could not confirm the socket may continue. */
  failure: 1011,
  /** The app was stopped, redeployed, or unpublished. */
  restart: 1012,
  /** App maintenance began; the viewer can reconnect when it ends. */
  tryAgainLater: 1013,
} as const;

/** What the app sent that is waiting for credential protection before it reaches the viewer. */
type Outgoing =
  | {
      readonly kind: "message";
      readonly data: Buffer;
      readonly binary: boolean;
    }
  | { readonly kind: "close"; readonly code: number; readonly reason: Buffer };

/** What a relay needs besides its two sockets. */
export interface RelayContext {
  /** Credentials already known to protect, from the handshake. */
  readonly secrets: readonly string[];
  /** The app's credentials from a lookup that begins after the call. */
  readonly fresh: () => Promise<readonly string[]>;
  /** Repeat the decision that admitted the socket: a close code ends it, undefined keeps it. */
  readonly recheck: () => Promise<number | undefined>;
  /** Logs protection events; never given message contents. */
  readonly log: FastifyBaseLogger;
  /** Called once, when both sides have closed. */
  readonly closed: () => void;
}

/** Whether a peer's close code may be sent on: RFC 6455's sendable codes, as `ws` accepts them. */
function sendable(code: number): boolean {
  return (
    (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) ||
    (code >= 3000 && code <= 4999)
  );
}

/** What a message counts toward a side's marks: its bytes and a share for the message itself. */
function charge(bytes: Buffer): number {
  return bytes.length + appMessageOverhead;
}

/** A received message as one buffer; `ws` gives a whole message as one Buffer by default. */
function bytesOf(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

/**
 * Relays one WebSocket between a viewer and a dynamic app, message by message, in order, keeping text
 * as text and binary as binary. Everything the app sends, messages and its close reason, waits in
 * order until a credential lookup that began after it arrived has finished, and is checked against
 * every credential the socket has learned, across message boundaries, before it reaches the viewer:
 * a credential provisioned or rotated while the socket is open is protected before the next app
 * output is released, and earlier credentials stay protected. A match, or a failed lookup, closes
 * both sides. Lookups are shared, so one covers every message that arrived before it began.
 * Messages are never stored beyond that wait or logged. What waits for each side, held or not yet
 * written, is bounded: each message counts its bytes and a fixed share, and past the high-water mark
 * the host stops reading from the other side until it falls to the low-water mark. The host pings
 * both sides and drops one that misses a pong, except a side it is holding back, which can't read
 * one, and periodically repeats the socket's admission decision.
 */
export class AppSocketRelay {
  // ===========================================
  // State
  // ===========================================

  /** Every credential this socket has learned; a rotated one stays protected. */
  private readonly secrets: Set<string>;
  private matcher: SecretMatcher;
  /** The end of the app's released output, for matches that span messages. */
  private carried: Buffer = Buffer.alloc(0);
  /** App output waiting for protection, oldest first. */
  private outgoing: Outgoing[] = [];
  /** What waits for each side, held for protection or not yet written, as messages charge it. */
  private toViewer = 0;
  private toApp = 0;
  private releasing = false;
  /** Set when the host or either side has started to end the socket. */
  private ending = false;
  private readonly answered = new Map<WebSocket, boolean>();
  private readonly timers: NodeJS.Timeout[] = [];
  /** Drops both connections if a closing handshake isn't finished in time. */
  private deadline: NodeJS.Timeout | undefined;
  private rechecking = false;
  private open = 2;

  // ===========================================
  // Construction
  // ===========================================

  /** Start relaying between two open sockets; the app's socket is paused until now. */
  constructor(
    private readonly viewer: WebSocket,
    private readonly app: WebSocket,
    private readonly context: RelayContext,
  ) {
    this.secrets = new Set(context.secrets);
    this.matcher = new SecretMatcher([...this.secrets]);
    for (const side of [viewer, app]) {
      this.answered.set(side, true);
      side.on("pong", () => this.answered.set(side, true));
      side.on("error", () => {});
      side.once("close", () => {
        if (--this.open === 0) this.finish();
      });
    }
    viewer.on("message", (data, binary) => this.fromViewer(data, binary));
    viewer.once("close", (code, reason) => this.viewerClosed(code, reason));
    app.on("message", (data, binary) =>
      this.enqueue({ kind: "message", data: bytesOf(data), binary }),
    );
    app.once("close", (code, reason) =>
      this.enqueue({ kind: "close", code, reason }),
    );
    this.timers.push(
      setInterval(() => this.ping(), appSocketPingInterval).unref(),
      setInterval(() => void this.recheck(), appSocketRecheckInterval).unref(),
    );
    // The app may have closed while the viewer's handshake completed, before these listeners.
    if (app.readyState === WebSocket.CLOSED) {
      this.open--;
      this.enqueue({ kind: "close", code: 1006, reason: Buffer.alloc(0) });
    }
    app.resume();
  }

  // ===========================================
  // Operations
  // ===========================================

  /** End both sides: the viewer with `code`, the app as going away. */
  end(code: number): void {
    if (this.ending) return;
    this.closing();
    this.outgoing = [];
    // A side already closing finishes within its close timeout.
    if (this.viewer.readyState === WebSocket.OPEN) this.viewer.close(code);
    if (this.app.readyState === WebSocket.OPEN)
      this.app.close(hostCloseCodes.goingAway);
  }

  // ===========================================
  // Viewer to app
  // ===========================================

  /** Send the viewer's message on; it is the viewer's own data and needs no protection. */
  private fromViewer(data: RawData, binary: boolean): void {
    if (this.ending || this.app.readyState !== WebSocket.OPEN) return;
    const bytes = bytesOf(data);
    const cost = charge(bytes);
    this.toApp += cost;
    this.app.send(bytes, { binary }, () => {
      this.toApp -= cost;
      this.flowed(this.viewer, this.toApp);
    });
    if (this.toApp > appSocketHighWater) this.viewer.pause();
  }

  /** The viewer closed: close the app the same way, and drop the app's output it can no longer get. */
  private viewerClosed(code: number, reason: Buffer): void {
    if (this.ending) return;
    this.closing();
    this.outgoing = [];
    if (this.app.readyState !== WebSocket.OPEN) return;
    if (sendable(code)) this.app.close(code, reason);
    else if (code === 1005) this.app.close();
    else this.app.close(hostCloseCodes.goingAway);
  }

  // ===========================================
  // App to viewer
  // ===========================================

  /** Hold the app's output in order until a lookup that began after it arrived has protected it. */
  private enqueue(item: Outgoing): void {
    if (this.ending) return;
    this.outgoing.push(item);
    this.toViewer += charge(item.kind === "message" ? item.data : item.reason);
    if (this.toViewer > appSocketHighWater) this.app.pause();
    void this.release();
  }

  /** Release held output batch by batch, each after a lookup that began once all of it had arrived. */
  private async release(): Promise<void> {
    if (this.releasing) return;
    this.releasing = true;
    try {
      while (this.outgoing.length && !this.ending) {
        const batch = this.outgoing;
        this.outgoing = [];
        let fresh: readonly string[];
        try {
          fresh = await this.context.fresh();
        } catch {
          this.blocked(hostCloseCodes.failure);
          return;
        }
        if (this.ending) return;
        this.learn(fresh);
        for (const item of batch) {
          try {
            this.carried = this.matcher.continued(
              this.carried,
              item.kind === "message" ? item.data : item.reason,
            );
          } catch {
            this.blocked(hostCloseCodes.policy);
            return;
          }
          if (item.kind === "close") {
            this.appClosed(item.code, item.reason);
            return;
          }
          const cost = charge(item.data);
          this.viewer.send(item.data, { binary: item.binary }, () => {
            this.toViewer -= cost;
            this.flowed(this.app, this.toViewer);
          });
        }
      }
    } finally {
      this.releasing = false;
    }
  }

  /** Protect credentials the latest lookup found, as well as every one found before. */
  private learn(fresh: readonly string[]): void {
    const before = this.secrets.size;
    for (const secret of fresh) this.secrets.add(secret);
    if (this.secrets.size !== before)
      this.matcher = new SecretMatcher([...this.secrets]);
  }

  /** The app closed, after its earlier messages reached the viewer: close the viewer the same way. */
  private appClosed(code: number, reason: Buffer): void {
    this.closing();
    if (this.viewer.readyState !== WebSocket.OPEN) return;
    if (sendable(code)) this.viewer.close(code, reason);
    else if (code === 1005) this.viewer.close();
    else this.viewer.close(hostCloseCodes.goingAway);
  }

  /** Output that would expose a credential, or couldn't be checked, ends the socket unsent. */
  private blocked(code: number): void {
    this.context.log.warn("App response blocked by credential protection");
    this.end(code);
  }

  // ===========================================
  // Flow control
  // ===========================================

  /** Read from `source` again once what waits for the other side is down to the low-water mark. */
  private flowed(source: WebSocket, waiting: number): void {
    if (!source.isPaused || waiting > appSocketLowWater) return;
    source.resume();
    // It couldn't read a pong while paused: judge it by the next ping instead.
    this.answered.set(source, true);
  }

  /** Drop a side that missed the last ping, then ping both again. */
  private ping(): void {
    for (const side of [this.viewer, this.app]) {
      // A side held back for the other isn't reading, so it can't answer.
      if (side.readyState !== WebSocket.OPEN || side.isPaused) continue;
      if (!this.answered.get(side)) {
        side.terminate();
        continue;
      }
      this.answered.set(side, false);
      side.ping();
    }
  }

  /** Repeat the admission decision; end the socket with its close code, or if it cannot be made. */
  private async recheck(): Promise<void> {
    if (this.rechecking || this.ending) return;
    this.rechecking = true;
    try {
      const code = await this.context.recheck();
      if (code !== undefined) this.end(code);
    } catch {
      this.end(hostCloseCodes.failure);
    } finally {
      this.rechecking = false;
    }
  }

  /** Stop relaying, and drop both connections if their closing handshakes take too long. */
  private closing(): void {
    this.ending = true;
    // Read both sides again, so their closing handshakes can finish.
    this.viewer.resume();
    this.app.resume();
    this.deadline ??= setTimeout(() => {
      this.viewer.terminate();
      this.app.terminate();
    }, appSocketCloseTimeout).unref();
  }

  /** Both sides closed: stop the timers and let the socket go. */
  private finish(): void {
    for (const timer of this.timers) clearInterval(timer);
    clearTimeout(this.deadline);
    this.context.closed();
  }
}
