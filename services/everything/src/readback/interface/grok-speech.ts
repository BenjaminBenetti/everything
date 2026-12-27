import type {
  GrokVoice,
  ReadbackProvider,
  VoiceSelection,
} from "@everything/conversation-contracts/readback";

/** No caller can supply a provider address, credential, model or audio format. */
export interface GrokSpeech {
  /** Wait for outstanding provider access, including token rotation after a timeout. */
  drain(): Promise<void>;
  /** List the chosen connection's available voices. */
  voices(
    ownerId: string,
    provider: ReadbackProvider,
    signal: AbortSignal,
  ): Promise<GrokVoice[]>;
  /** Recheck the publication after catalog lookup, immediately before sending text. */
  speak(
    ownerId: string,
    selection: VoiceSelection,
    text: string | undefined,
    signal: AbortSignal,
    beforeSend?: () => Promise<void>,
  ): Promise<{ audio: Buffer; voiceName: string }>;
}
