import type {
  GrokVoice,
  ReadbackMessage,
  ReadbackProvider,
  ReadbackSetting,
  ReadbackVoice,
  VoiceSelection,
} from "@everything/conversation-contracts/readback";
import type { ReadbackAudio } from "../model/readback.js";
import type { ListeningOperations } from "./listening.js";

/** Browser-only use cases. A request can address a saved reply or a fixed sample, never supply text. */
export interface ReadbackOperations {
  readonly listening: Pick<ListeningOperations, "reserve" | "renew" | "revoke">;
  /** Complete connection work and invalidate preview proofs before storage replacement. */
  drain(): Promise<void>;
  settings(ownerId: string): Promise<ReadbackSetting[]>;
  save(
    ownerId: string,
    agentId: string,
    revision: string | null,
    voice: ReadbackVoice | null,
    signal: AbortSignal,
  ): Promise<void>;
  voices(
    ownerId: string,
    provider: ReadbackProvider,
    signal: AbortSignal,
  ): Promise<GrokVoice[]>;
  preview(
    ownerId: string,
    voice: VoiceSelection,
    signal: AbortSignal,
  ): Promise<Buffer>;
  message(
    ownerId: string,
    request: ReadbackMessage,
    signal: AbortSignal,
  ): Promise<ReadbackAudio | null>;
}
