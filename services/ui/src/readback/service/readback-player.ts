import type {
  ListeningTarget,
  ReadbackMessage,
  VoiceSelection,
} from "@everything/conversation-contracts/readback";
import type {
  AudioOutput,
  PlaybackEnvironment,
} from "../interface/playback.js";
import type { ReadbackClient } from "../interface/readback-client.js";
import { readbackNotice } from "../model/readback-notice.js";
import { ListeningSession } from "./listening-session.js";

/** A saved publication or the fixed preview. No chat text, tokens or audio are queued. */
export type PlaybackItem =
  | {
      readonly request: ReadbackMessage;
      readonly name: string;
    }
  | {
      readonly request: VoiceSelection;
      readonly onPreview: () => void;
    };

type Mode = "automatic" | "manual" | "preview";
interface PlaybackState {
  readonly mode: Mode | null;
  readonly phase: "idle" | "loading" | "playing" | "paused" | "blocked";
  readonly current: PlaybackItem | null;
  readonly queued: number;
  readonly notice: string;
}
const idle: PlaybackState = {
  mode: null,
  phase: "idle",
  current: null,
  queued: 0,
  notice: "",
};
const maxBacklog = 20;

interface Session {
  readonly directId: string | undefined;
  readonly listener: ListeningSession | undefined;
  readonly lifetime: AbortController;
  readonly output: AudioOutput;
  readonly queue: PlaybackItem[];
  active: AbortController | null;
  confirm: (() => void) | undefined;
}

/** Own one audio device and a serial, bounded queue. Each new gesture invalidates stale async work. */
export class ReadbackPlayer {
  private state = idle;
  private readonly listeners = new Set<() => void>();
  private session: Session | null = null;
  private transition = Promise.resolve();
  private recording = false;

  constructor(
    private readonly client: Pick<
      ReadbackClient,
      "audio" | "reserve" | "renew" | "revoke"
    >,
    private readonly environment: PlaybackEnvironment,
  ) {}

  // ===========================================
  // React subscription and user gestures
  // ===========================================

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Open audio immediately on a gesture. Confirm opt-in once both the lease and audio are ready. */
  listen(
    target: ListeningTarget,
    baseline: (signal: AbortSignal) => Promise<void>,
    confirm?: () => void,
  ): void {
    this.start(
      "automatic",
      [],
      "agentId" in target ? target.agentId : undefined,
      { target, baseline, confirm },
    );
  }

  /** Order a prompt immediately after a toggle without making chat depend on a successful lease. */
  async beforeSend(): Promise<void> {
    let pending;
    do {
      pending = this.transition;
      await pending;
    } while (pending !== this.transition);
  }

  /** Manual replay takes priority but leaves subsequent automatic replies in order. */
  play(item: PlaybackItem): void {
    if ("onPreview" in item) this.start("preview", [item]);
    else if (this.state.mode === "automatic" && this.session) {
      const session = this.session;
      const index = session.queue.findIndex(
        (next) =>
          "name" in next && next.request.messageId === item.request.messageId,
      );
      if (index >= 0) session.queue.splice(index, 1);
      if (session.queue.length >= maxBacklog) {
        this.stop(
          "Too many replies to read in order. Turn listening on again for new replies.",
        );
        return;
      }
      session.queue.unshift(item);
      if (this.state.phase === "blocked" || this.state.phase === "paused")
        this.resume();
      this.skip();
    } else
      this.start(
        "manual",
        [item],
        "agentId" in item.request ? item.request.agentId : undefined,
      );
  }

  /** Backpressure ends automatic use without silently losing part of a burst. */
  enqueue(items: readonly PlaybackItem[]): void {
    const session = this.session;
    if (this.state.mode !== "automatic" || !session || !items.length) return;
    if (session.queue.length + items.length > maxBacklog) {
      this.stop(
        "Too many replies to read in order. Turn listening on again for new replies.",
      );
      return;
    }
    session.queue.push(...items);
    this.update({ queued: session.queue.length });
    this.pump(session);
  }

  /** Stop before microphone access and block every new gesture while recording. */
  microphone(active: boolean): void {
    this.recording = active;
    if (active) this.stop();
  }

  /** A cross-tab reset invalidates even a pending baseline or playback on an empty chat. */
  resetConversation(agentId: string): void {
    if (this.session?.directId === agentId) this.stop();
  }

  pause(): void {
    const session = this.session;
    if (!session || this.state.phase !== "playing") return;
    this.update({ phase: "paused" });
    void session.output.pause().catch(() => {
      if (session === this.session)
        this.stop("Couldn’t pause audio. Playback stopped.");
    });
  }

  /** Resume the existing buffer or a blocked start, never resubmit a paid request. */
  resume(): void {
    const session = this.session;
    if (!session || !["paused", "blocked"].includes(this.state.phase)) return;
    void session.output
      .resume()
      .then((ready) => {
        if (
          this.session !== session ||
          !ready ||
          !["blocked", "paused"].includes(this.state.phase)
        )
          return;
        this.update({ phase: session.active ? "playing" : "idle" });
        this.pump(session);
      })
      .catch(() => {
        if (this.session === session) this.stop("Couldn’t resume audio.");
      });
  }

  /** Discard any remaining parts of this one publication. */
  skip(): void {
    const session = this.session;
    if (!session) return;
    if (session.active) session.active.abort();
    else this.pump(session);
  }

  /** Abort requests, silence the current source and release the cross-tab lock synchronously. */
  stop = (notice = ""): void => {
    const session = this.session;
    this.session = null;
    if (session) {
      session.lifetime.abort();
      if (session.listener) this.orderSendAfter(session.listener.close());
      session.active?.abort();
      session.output.close();
    }
    this.update({ ...idle, notice });
  };

  // ===========================================
  // Playback lifecycle
  // ===========================================

  /** Keep a prior mute in the send barrier even if the next opt-in is cancelled immediately. */
  private orderSendAfter(transition: Promise<void>): void {
    this.transition = this.transition.then(() => transition);
  }

  private start(
    mode: Mode,
    queue: PlaybackItem[],
    directId?: string,
    listening?: {
      target: ListeningTarget;
      baseline(signal: AbortSignal): Promise<void>;
      confirm: (() => void) | undefined;
    },
  ): void {
    this.stop();
    if (this.recording) {
      this.stop("Finish dictation before playing audio.");
      return;
    }
    try {
      const output = this.environment.open(() => {
        if (this.session?.output === output && this.state.phase === "playing")
          this.update({ phase: "blocked" });
      });
      const lifetime = new AbortController();
      const listener =
        listening &&
        new ListeningSession(this.client, lifetime.signal, () => {
          if (!lifetime.signal.aborted)
            this.stop(
              "Listening stopped. Check your connection and voice settings, then try again.",
            );
        });
      if (listener) this.orderSendAfter(listener.ready);
      const session: Session = {
        directId,
        listener,
        output,
        queue,
        lifetime,
        active: null,
        confirm: listening?.confirm,
      };
      this.session = session;
      this.update({ mode, phase: "loading", current: queue[0] ?? null });
      void Promise.all([
        output.resume(),
        this.environment.claim(lifetime.signal, () => {
          if (this.session === session)
            this.stop("This tab lost audio access. Turn listening on again.");
        }),
        listening?.baseline(lifetime.signal),
      ])
        .then(async ([running, claimed]) => {
          if (this.session !== session) return;
          if (!claimed) {
            this.stop(
              "Playback needs an available browser tab. Stop listening in any other tab and try again.",
            );
            return;
          }
          if (listening && listener) await listener.activate(listening.target);
          if (this.session !== session) return;
          this.update({ phase: running ? "idle" : "blocked" });
          this.pump(session);
        })
        .catch(() => {
          if (this.session === session) this.unsupported();
        });
    } catch {
      this.unsupported();
    }
  }

  private unsupported(): void {
    this.stop(
      "This browser couldn’t start audio. Try another browser or check audio permissions.",
    );
  }

  /** Only the active job can acknowledge a preview, advance the queue or report a failure. */
  private pump(session: Session): void {
    if (
      this.session !== session ||
      session.active ||
      this.state.phase !== "idle"
    )
      return;
    if (!session.queue.length && this.state.mode !== "automatic")
      return this.stop();
    if (!session.output.running) {
      this.update({ phase: "blocked" });
      return;
    }
    // A blocked start reaches here only after a successful Tap to resume.
    const confirm = session.confirm;
    session.confirm = undefined;
    confirm?.();
    const item = session.queue.shift();
    if (!item) return;
    const job = new AbortController();
    session.active = job;
    this.update({
      current: item,
      phase: "loading",
      queued: session.queue.length,
    });
    void this.run(session, item, job.signal)
      .catch((error: unknown) => {
        if (!job.signal.aborted && this.session === session)
          this.stop(readbackNotice(error));
      })
      .finally(() => {
        if (this.session !== session) return;
        session.active = null;
        this.update({ phase: "idle", current: null });
        this.pump(session);
      });
  }

  /** Fetch just in time. The browser releases each decoded buffer before requesting the next part. */
  private async run(
    session: Session,
    item: PlaybackItem,
    signal: AbortSignal,
  ): Promise<void> {
    const result = await this.client.audio(item.request, signal);
    signal.throwIfAborted();
    if (!result) return;
    await session.output.play(result.bytes, signal, () => {
      if (signal.aborted) return;
      this.update({ phase: session.output.running ? "playing" : "blocked" });
      if ("onPreview" in item) item.onPreview();
    });
    // Returning through pump rechecks the output before paying for another part.
    if (
      signal.aborted ||
      !("name" in item) ||
      item.request.part + 1 >= result.parts
    )
      return;
    session.queue.unshift({
      ...item,
      request: { ...item.request, part: item.request.part + 1 },
    });
  }

  private update(patch: Partial<PlaybackState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
}
