import { EntitySchema } from "typeorm";
import { baseColumns } from "@everything/persistence/schema";
import { readbackLimits } from "@everything/conversation-contracts/readback";
import {
  voiceIdPattern,
  type ReadbackRecord,
  type ReadbackRewriteRecord,
} from "../model/readback.js";

/** Share the teammate's key and enforce its ownership in the database too. */
export const ReadbackEntity = new EntitySchema<ReadbackRecord>({
  name: "ReadbackRecord",
  tableName: "agent_readback",
  columns: {
    ...baseColumns,
    ownerId: { name: "owner_id", type: "text" },
    provider: { type: "text" },
    voiceId: { name: "voice_id", type: "text" },
    voiceName: { name: "voice_name", type: "text" },
    legacySkipActions: { name: "skip_actions", type: "boolean", default: true },
    revision: { type: "uuid" },
  },
  relations: {
    rewrite: {
      type: "one-to-one",
      target: "ReadbackRewriteRecord",
      inverseSide: "voice",
      eager: true,
      persistence: false,
    },
  },
  uniques: [
    {
      name: "agent_readback_revision_key",
      columns: ["ownerId", "id", "revision"],
    },
  ],
  indices: [{ name: "agent_readback_owner", columns: ["ownerId"] }],
  foreignKeys: [
    {
      name: "agent_readback_agent_fkey",
      target: "AgentDefinition",
      columnNames: ["ownerId", "id"],
      referencedColumnNames: ["ownerId", "id"],
      onDelete: "CASCADE",
    },
  ],
  checks: [
    {
      name: "agent_readback_provider_check",
      expression: "provider IN ('grok', 'xai')",
    },
    {
      name: "agent_readback_voice_id_check",
      expression: `voice_id ~ '${voiceIdPattern}'`,
    },
    {
      name: "agent_readback_voice_name_check",
      expression: `length(btrim(voice_name)) BETWEEN 1 AND ${readbackLimits.voiceName}`,
    },
  ],
});

/** A marker can only join the exact voice revision saved in the same transaction. */
export const ReadbackRewriteEntity = new EntitySchema<ReadbackRewriteRecord>({
  name: "ReadbackRewriteRecord",
  tableName: "agent_readback_rewrite",
  columns: {
    ...baseColumns,
    ownerId: { name: "owner_id", type: "text" },
    revision: { type: "uuid" },
  },
  relations: {
    voice: {
      type: "one-to-one",
      target: "ReadbackRecord",
      inverseSide: "rewrite",
      onDelete: "CASCADE",
      nullable: false,
      joinColumn: [
        {
          name: "owner_id",
          referencedColumnName: "ownerId",
          foreignKeyConstraintName: "agent_readback_rewrite_voice_fkey",
        },
        { name: "id", referencedColumnName: "id" },
        { name: "revision", referencedColumnName: "revision" },
      ],
    },
  },
});
