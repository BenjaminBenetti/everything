import type { ChannelMessagePage } from "@everything/conversation-contracts/channel";
import type { AgentDefinition } from "../../agent/model/agent.js";
import type { MessageDelivery } from "../../runtime/interface/agent-session.js";
import type { MemberScope } from "../model/channel.js";

/** A single member receives public identities, its own settings and two turn-bound capabilities. */
export interface ChannelTurn {
  readonly channelId: string;
  readonly name: string;
  readonly members: readonly Pick<AgentDefinition, "id" | "name">[];
  /** Additional passes available after this turn, even if several teammates publish. */
  readonly remainingFollowUps: number;
  /** The last message visible at the start of this pass. */
  readonly through: string;
  readonly sendMessage: MessageDelivery;
  /** No target, owner or session can be selected by a tool. */
  history(before?: string, after?: string): Promise<ChannelMessagePage>;
}

/** The runtime controls the lifetime of each private (teammate, channel) transcript. */
export interface ChannelSessions {
  /** Prompt exactly once, allowing silence, and settle tools before returning. */
  respond(
    agent: AgentDefinition,
    turn: ChannelTurn,
    signal: AbortSignal,
  ): Promise<void>;
  /** Remove one private history after channel deletion and turn shutdown. */
  forget(scope: MemberScope): Promise<void>;
}

/** Prevent a workspace being reopened between runtime shutdown and teammate removal. */
export interface ChannelRetirement {
  /** Revoke, drain and fence a teammate while its workspace is being removed. */
  retire(
    ownerId: string,
    agentId: string,
    remove: () => Promise<void>,
  ): Promise<void>;
}
