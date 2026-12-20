import type {
  Channel,
  ChannelMessage,
  ChannelSettings,
} from "@everything/conversation-contracts/channel";
import type { BaseEntity, OwnedEntity } from "@everything/persistence/entity";
import type { OwnerScope } from "@everything/persistence/repository";
import { channelLimits } from "@everything/conversation-contracts/channel";
import { messageTextMaxLength } from "@everything/conversation-contracts";
import {
  ChannelSettingsError,
  ChannelTextError,
} from "../error/channel-errors.js";

/** Bound a resource to the verified owner before looking up any participants or messages. */
export interface ChannelScope extends OwnerScope {
  readonly channelId: string;
}

/** A teammate's access to a single channel. */
export interface MemberScope extends ChannelScope {
  readonly agentId: string;
}

/** The directory projection contains only current members. */
export interface ChannelDefinition extends OwnedEntity, Channel {}

/** The public message excludes its ordering key and storage scope. */
export interface PublishedMessage extends BaseEntity, ChannelMessage {}

/** Normalize UUID case before checking uniqueness and binding any work to an identity. */
export function channelSettings(input: ChannelSettings): ChannelSettings {
  const name = input.name.trim();
  const memberIds = input.memberIds.map((id) => id.toLowerCase());
  const { followUpLimit } = input;
  if (
    !name ||
    [...name].length > channelLimits.nameLength ||
    name.includes("\0") ||
    !memberIds.length ||
    memberIds.some(
      (id) => !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id),
    ) ||
    new Set(memberIds).size !== memberIds.length ||
    !Number.isInteger(followUpLimit) ||
    followUpLimit < 0 ||
    followUpLimit > channelLimits.maxFollowUpLimit
  )
    throw new ChannelSettingsError();
  return { name, memberIds, followUpLimit };
}

/** Apply the same delivery policy to both HTTP input and the teammate's tool. */
export function channelText(text: string): string {
  if (
    !text.trim() ||
    text.includes("\0") ||
    [...text].length > messageTextMaxLength
  )
    throw new ChannelTextError();
  return text;
}
