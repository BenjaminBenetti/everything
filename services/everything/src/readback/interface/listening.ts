import type {
  ListeningTarget,
  ReadbackMessage,
} from "@everything/conversation-contracts/readback";

/** Pin one request to the activation present before its first asynchronous lookup. */
export interface ListeningPlayback {
  readonly signal: AbortSignal;
  /** A channel's speaker must come from the publication, never from the browser. */
  verify(agentId: string): Promise<void>;
  /** Admit an action batch at most once for this reply during the activation. */
  claim(): void;
}

/** Browser operations on one expiring reservation. Only a renewal can make it active. */
export interface ListeningOperations {
  reserve(ownerId: string, target: ListeningTarget): Promise<string>;
  renew(ownerId: string, id: string): Promise<void>;
  revoke(ownerId: string, id: string): void;
  playback(
    ownerId: string,
    request: ReadbackMessage,
  ): ListeningPlayback | undefined;
  voiceChanged(ownerId: string, agentId: string): void;
  reset(ownerId: string, agentId: string): void;
  clear(): void;
}

/** The runtime can ask about its own public turn, without seeing any voice or client data. */
export interface ListeningReader {
  active(
    ownerId: string,
    agentId: string,
    channelId?: string,
  ): Promise<boolean>;
}
