import type { OwnedEntity } from "@everything/persistence/entity";
import {
  readbackLimits,
  type ReadbackVoice,
} from "@everything/conversation-contracts/readback";

/** Provider voice IDs are opaque, bounded identifiers, including custom catalog entries. */
export const voiceIdPattern =
  "^[a-zA-Z0-9_.:-]{1," + readbackLimits.voiceId + "}$";

/** Only a provider-returned name can label a saved voice. */
export interface NamedVoice extends ReadbackVoice {
  readonly voiceName: string;
}

/** One non-secret selection per teammate, keyed by its ID. */
export interface StoredReadback extends OwnedEntity, NamedVoice {
  readonly revision: string;
}

/** The old column remains part of the v0.30 backup layout. Neither value authorizes inference. */
export interface ReadbackRecord extends Omit<StoredReadback, "rewriteActions"> {
  readonly legacySkipActions: boolean;
  readonly rewrite: ReadbackRewriteRecord | null;
}

/** An explicit opt-in belongs to one owned voice revision and cannot survive removal. */
export interface ReadbackRewriteRecord extends OwnedEntity {
  readonly revision: string;
  readonly voice?: ReadbackRecord;
}

/** One bounded MP3 at a time. No message text is returned to the browser. */
export interface ReadbackAudio {
  readonly audio: Buffer;
  readonly parts: number;
}
