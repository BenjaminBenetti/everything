import { EntitySchema } from "typeorm";
import { baseColumns } from "@everything/persistence/schema";
import { readbackLimits } from "@everything/conversation-contracts/readback";
import { voiceIdPattern, type StoredReadback } from "../model/readback.js";

/** Share the teammate's key and enforce its ownership in the database too. */
export const ReadbackEntity = new EntitySchema<StoredReadback>({
  name: "StoredReadback",
  tableName: "agent_readback",
  columns: {
    ...baseColumns,
    ownerId: { name: "owner_id", type: "text" },
    provider: { type: "text" },
    voiceId: { name: "voice_id", type: "text" },
    voiceName: { name: "voice_name", type: "text" },
    skipActions: { name: "skip_actions", type: "boolean", default: true },
    revision: { type: "uuid" },
  },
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
