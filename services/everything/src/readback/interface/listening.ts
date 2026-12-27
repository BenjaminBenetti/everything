import type { ListeningTarget } from "@everything/conversation-contracts/readback";

/** Browser operations on one expiring reservation. Only a renewal can make it active. */
export interface ListeningOperations {
  reserve(ownerId: string, target: ListeningTarget): Promise<string>;
  renew(ownerId: string, id: string): Promise<void>;
  revoke(ownerId: string, id: string): void;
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
