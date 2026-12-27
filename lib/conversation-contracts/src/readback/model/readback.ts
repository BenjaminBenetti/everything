/** The owner's explicit Grok connection is independent of the teammate's chat model. */
export type ReadbackProvider = "grok" | "xai";

/** Display data projected from the selected connection's voice catalog. */
export interface GrokVoice {
  readonly id: string;
  readonly name: string;
  readonly language: string | null;
}

/** Identifies one catalog voice for a fixed preview. */
export interface VoiceSelection {
  readonly provider: ReadbackProvider;
  readonly voiceId: string;
}

/** A voice belongs to a teammate, while listening is an explicit, local gesture. */
export interface ReadbackVoice extends VoiceSelection {
  /** Only an explicit opt-in permits a separate model request during playback. */
  readonly rewriteActions: boolean;
}

/** Pin playback to the settings the owner saw, including the billing connection. */
export interface ReadbackRevision {
  readonly agentId: string;
  readonly revision: string;
}

/** The voice displayed for one teammate at a particular revision. */
export interface ReadbackSetting extends ReadbackVoice, ReadbackRevision {
  readonly voiceName: string;
}

/** A direct voice or the channel and all configured voices the owner confirmed. */
export type ListeningTarget =
  | ReadbackRevision
  | {
      readonly channelId: string;
      readonly revision: string;
      readonly voices: readonly ReadbackRevision[];
    };

/** Only a visible browser holding the playback lock renews its listening reservation. */
export const listeningHeartbeatMs = 10_000;

/** Omit all message content and resolve the actual speaker from exactly one saved log. */
export type ReadbackMessage = {
  readonly messageId: string;
  readonly revision: string;
  readonly part: number;
} & ({ readonly agentId: string } | { readonly channelId: string });

/** Limit one request and its decoded audio independently of the full message length. */
export const readbackLimits = {
  voiceId: 128,
  voiceName: 100,
  language: 64,
  voices: 500,
  partLength: 1_500,
  parts: 48,
  audioBytes: 6 * 1024 * 1024,
  previewBytes: 512 * 1024,
} as const;

export {
  hasSpeechCue,
  speechCues,
  speechMarkup,
  type SpeechCue,
  type SpeechMarkup,
} from "./speech-markup.js";
