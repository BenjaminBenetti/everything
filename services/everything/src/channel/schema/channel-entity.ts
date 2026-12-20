import { EntitySchema } from "typeorm";
import { baseColumns } from "@everything/persistence/schema";
import { channelLimits } from "@everything/conversation-contracts/channel";
import type {
  ChannelRecord,
  ChannelMemberRecord,
} from "../model/channel-record.js";

/** Composite keys keep membership and history under the same owner as the channel. */
export const ChannelEntity = new EntitySchema<ChannelRecord>({
  name: "ChannelRecord",
  tableName: "channels",
  columns: {
    ...baseColumns,
    ownerId: { name: "owner_id", type: "text" },
    name: { type: "text" },
    followUpLimit: {
      name: "follow_up_limit",
      type: "integer",
      default: channelLimits.defaultFollowUpLimit,
    },
    revision: { type: "uuid" },
  },
  relations: {
    members: {
      type: "one-to-many",
      target: "ChannelMemberRecord",
      inverseSide: "channel",
      eager: true,
      persistence: false,
    },
  },
  uniques: [{ name: "channels_owner_id_key", columns: ["ownerId", "id"] }],
  checks: [
    {
      name: "channels_name_check",
      expression: `length(btrim(name)) BETWEEN 1 AND ${channelLimits.nameLength}`,
    },
    {
      name: "channels_follow_up_limit_check",
      expression: `follow_up_limit BETWEEN 0 AND ${channelLimits.maxFollowUpLimit}`,
    },
  ],
});

/** Deleting a teammate revokes access without deleting any channel or published message. */
export const ChannelMemberEntity = new EntitySchema<ChannelMemberRecord>({
  name: "ChannelMemberRecord",
  tableName: "channel_members",
  columns: {
    ...baseColumns,
    ownerId: { name: "owner_id", type: "text" },
    channelId: { name: "channel_id", type: "uuid" },
    agentId: { name: "agent_id", type: "uuid" },
    position: { type: "integer", nullable: true },
  },
  relations: {
    channel: {
      type: "many-to-one",
      target: "ChannelRecord",
      onDelete: "CASCADE",
      nullable: false,
      joinColumn: [
        {
          name: "owner_id",
          referencedColumnName: "ownerId",
          foreignKeyConstraintName: "channel_members_channel_fkey",
        },
        {
          name: "channel_id",
          referencedColumnName: "id",
          foreignKeyConstraintName: "channel_members_channel_fkey",
        },
      ],
    },
  },
  foreignKeys: [
    {
      name: "channel_members_agent_fkey",
      target: "AgentDefinition",
      columnNames: ["ownerId", "agentId"],
      referencedColumnNames: ["ownerId", "id"],
      onDelete: "CASCADE",
    },
  ],
  indices: [{ name: "channel_members_agent", columns: ["agentId"] }],
  uniques: [
    { name: "channel_members_pair_key", columns: ["channelId", "agentId"] },
    { name: "channel_members_order_key", columns: ["channelId", "position"] },
  ],
  checks: [
    { name: "channel_members_position_check", expression: "position >= 0" },
  ],
});
