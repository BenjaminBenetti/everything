/** A single gesture-unlocked output, created on demand and closed on cancellation. */
export interface AudioOutput {
  readonly running: boolean;
  resume(): Promise<boolean>;
  pause(): Promise<void>;
  play(
    bytes: ArrayBuffer,
    signal: AbortSignal,
    started: () => void,
  ): Promise<void>;
  close(): void;
}

/** Browser capabilities are injected so cancellation and blocked playback are testable without audio. */
export interface PlaybackEnvironment {
  open(interrupted: () => void): AudioOutput;
  claim(signal: AbortSignal, lost: () => void): Promise<boolean>;
}
