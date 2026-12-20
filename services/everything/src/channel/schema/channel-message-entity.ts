import { agentAvatarIds } from "@everything/agent-contracts/avatar";
import { EntitySchema } from "typeorm";
import { baseColumns } from "@everything/persistence/schema";
import { messageTextMaxLength } from "@everything/conversation-contracts";
import { agentLimits } from "../../agent/model/agent.js";
import type { ChannelMessageRecord } from "../model/channel-record.js";

/** Public text only. The sender snapshot is all present or all absent for a user post. */
export const ChannelMessageEntity = new EntitySchema<ChannelMessageRecord>({
  name: "ChannelMessageRecord",
  tableName: "channel_messages",
  columns: {
    ...baseColumns,
    ownerId: { name: "owner_id", type: "text" },
    channelId: { name: "channel_id", type: "uuid" },
    sequence: { type: "bigint", generated: "increment" },
    senderId: { name: "sender_id", type: "uuid", nullable: true },
    senderName: { name: "sender_name", type: "text", nullable: true },
    senderAvatarId: { name: "sender_avatar_id", type: "text", nullable: true },
    text: { type: "text" },
  },
  foreignKeys: [
    {
      name: "channel_messages_channel_fkey",
      target: "ChannelRecord",
      columnNames: ["ownerId", "channelId"],
      referencedColumnNames: ["ownerId", "id"],
      onDelete: "CASCADE",
    },
  ],
  indices: [
    { name: "channel_messages_history", columns: ["channelId", "sequence"] },
  ],
  uniques: [{ name: "channel_messages_sequence_key", columns: ["sequence"] }],
  checks: [
    {
      name: "channel_messages_text_check",
      expression: `length(text) BETWEEN 1 AND ${messageTextMaxLength}`,
    },
    {
      name: "channel_messages_sender_check",
      expression: `(sender_id IS NULL AND sender_name IS NULL AND sender_avatar_id IS NULL) OR (sender_id IS NOT NULL AND sender_name IS NOT NULL AND length(sender_name) BETWEEN 1 AND ${agentLimits.nameLength} AND sender_avatar_id IS NOT NULL AND sender_avatar_id IN (${agentAvatarIds.map((id) => `'${id}'`).join(", ")}))`,
    },
  ],
});
