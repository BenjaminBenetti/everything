import type { ChannelSettings } from "@everything/conversation-contracts/channel";
import type {
  OwnerScope,
  Repository,
} from "@everything/persistence/repository";
import type { AgentDefinition } from "../../agent/model/agent.js";
import type { ChannelDefinition, ChannelScope } from "../model/channel.js";

/** Manage an owner's directory and the membership of each channel. */
export interface ChannelRepository extends Repository<
  ChannelDefinition,
  OwnerScope
> {
  /** Save the settings and verified membership together. */
  create(
    scope: OwnerScope,
    settings: ChannelSettings,
  ): Promise<ChannelDefinition>;
  /** Replace settings only at the revision the user edited. */
  update(
    scope: ChannelScope,
    revision: string,
    settings: ChannelSettings,
  ): Promise<ChannelDefinition>;
  /** Resolve current members in order, with private profiles for their own turns only. */
  participants(scope: ChannelScope): Promise<readonly AgentDefinition[]>;
  /** Include former members only when removing the channel's private histories. */
  sessionOwners(scope: ChannelScope): Promise<readonly string[]>;
}
