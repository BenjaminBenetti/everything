import type { OwnedEntity } from "@everything/persistence/entity";
import type { AgentAvatarId } from "@everything/agent-contracts/avatar";

/** The ordering of the eager collection is reconstructed from member positions. */
export interface ChannelRecord extends OwnedEntity {
  readonly name: string;
  readonly followUpLimit: number;
  readonly revision: string;
  readonly members: ChannelMemberRecord[];
}

/**
 * A null position revokes membership. Remember former pairs so rejoining resumes their own
 * history and deleting a channel can erase all of its private sessions.
 */
export interface ChannelMemberRecord extends OwnedEntity {
  readonly channelId: string;
  readonly agentId: string;
  readonly position: number | null;
  readonly channel?: ChannelRecord;
}

/** Snapshot the speaker independently of the mutable teammate directory. */
export interface ChannelMessageRecord extends OwnedEntity {
  readonly channelId: string;
  readonly sequence: string;
  readonly senderId: string | null;
  readonly senderName: string | null;
  readonly senderAvatarId: AgentAvatarId | null;
  readonly text: string;
}
