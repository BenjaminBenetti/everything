import type {
  AudioOutput,
  PlaybackEnvironment,
} from "../interface/playback.js";
import { readbackVolume } from "./readback-volume.js";

/** One source at a time under the existing CSP. No media URLs or persistent audio elements. */
class WebAudioOutput implements AudioOutput {
  private readonly context = new AudioContext();
  private readonly volume = this.context.createGain();
  private readonly unsubscribe: () => void;

  constructor(interrupted: () => void) {
    this.volume.gain.value = readbackVolume.snapshot() / 100;
    this.volume.connect(this.context.destination);
    this.unsubscribe = readbackVolume.subscribe(() => this.adjustVolume());
    this.context.onstatechange = () => {
      if (!this.running) interrupted();
    };
  }

  get running(): boolean {
    return this.context.state === "running";
  }

  /** Smooth live changes, but resume a suspended buffer at the chosen level from its first frame. */
  private adjustVolume(): void {
    const { gain } = this.volume;
    const now = this.context.currentTime;
    const current = gain.value;
    const target = readbackVolume.snapshot() / 100;
    gain.cancelScheduledValues(now);
    if (this.running) {
      gain.setValueAtTime(current, now);
      gain.linearRampToValueAtTime(target, now + 0.015);
    } else gain.setValueAtTime(target, now);
  }

  /** Some mobile browsers leave resume pending until a new gesture. Offer a retry without paying. */
  async resume(): Promise<boolean> {
    const attempt = this.context.resume();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        attempt,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 1200);
        }),
      ]);
      return this.running;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Suspending preserves the offset in the current buffer. */
  pause(): Promise<void> {
    return this.context.suspend();
  }

  /** Decoding cannot be cancelled, so check the caller again immediately before starting the source. */
  async play(
    bytes: ArrayBuffer,
    signal: AbortSignal,
    started: () => void,
  ): Promise<void> {
    signal.throwIfAborted();
    const buffer = await this.context.decodeAudioData(bytes);
    signal.throwIfAborted();
    if (document.hidden) throw new Error("The page is hidden");
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.volume);
    let finish!: () => void;
    try {
      await new Promise<void>((resolve) => {
        finish = resolve;
        source.onended = finish;
        source.start();
        signal.addEventListener("abort", stop, { once: true });
        started();
      });
    } finally {
      signal.removeEventListener("abort", stop);
      source.onended = null;
      source.disconnect();
    }

    /** A suspended source might not dispatch ended until the next resume. */
    function stop(): void {
      source.stop();
      finish();
    }
  }

  /** Release decoded buffers and the device on every exit. */
  close(): void {
    this.unsubscribe();
    this.volume.disconnect();
    this.context.onstatechange = null;
    void this.context.close().catch(() => {});
  }
}

/** Hold the origin's single output lock until this listening session stops, even between replies. */
export const browserPlayback: PlaybackEnvironment = {
  open: (interrupted) => new WebAudioOutput(interrupted),
  claim(signal, lost) {
    if (!navigator.locks) throw new Error("Web Locks unavailable");
    if (document.hidden) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let held = false;
      void navigator.locks
        .request("everything-readback", { ifAvailable: true }, async (lock) => {
          if (!lock || signal.aborted) return resolve(false);
          held = true;
          resolve(true);
          await new Promise<void>((release) =>
            signal.addEventListener("abort", () => release(), { once: true }),
          );
        })
        .catch(() => {
          if (held && !signal.aborted) lost();
          resolve(false);
        });
    });
  },
};
