import type {
  GrokVoice,
  ListeningTarget,
  ReadbackMessage,
  ReadbackProvider,
  ReadbackSetting,
  ReadbackVoice,
  VoiceSelection,
} from "@everything/conversation-contracts/readback";

/** Audio only lives until the player decodes the current part. */
export interface AudioPart {
  readonly bytes: ArrayBuffer;
  readonly parts: number;
}

/** Keep paid calls out of query caches, background refreshes and retries. */
export interface ReadbackClient {
  reserve(target: ListeningTarget, signal: AbortSignal): Promise<string>;
  renew(id: string, signal: AbortSignal): Promise<void>;
  revoke(id: string, signal: AbortSignal): Promise<void>;
  settings(signal: AbortSignal): Promise<readonly ReadbackSetting[]>;
  save(
    agentId: string,
    revision: string | null,
    voice: ReadbackVoice | null,
  ): Promise<void>;
  voices(
    provider: ReadbackProvider,
    signal: AbortSignal,
  ): Promise<readonly GrokVoice[]>;
  audio(
    request: ReadbackMessage | VoiceSelection,
    signal: AbortSignal,
  ): Promise<AudioPart | null>;
}
