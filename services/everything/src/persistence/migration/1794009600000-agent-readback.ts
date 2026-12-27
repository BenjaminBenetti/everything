import { Table, type MigrationInterface, type QueryRunner } from "typeorm";

/** A voice belongs to the owned teammate and survives changes to chat settings or history. */
export class AgentReadback1794009600000 implements MigrationInterface {
  /** Existing teammates start without a voice. The browser's listening state is never stored. */
  async up(runner: QueryRunner): Promise<void> {
    await runner.createTable(
      new Table({
        name: "agent_readback",
        columns: [
          {
            name: "id",
            type: "uuid",
            isPrimary: true,
            primaryKeyConstraintName: "agent_readback_pkey",
          },
          { name: "owner_id", type: "text" },
          { name: "provider", type: "text" },
          { name: "voice_id", type: "text" },
          { name: "voice_name", type: "text" },
          { name: "skip_actions", type: "boolean", default: true },
          { name: "revision", type: "uuid" },
          { name: "created_at", type: "timestamptz", default: "now()" },
        ],
        indices: [{ name: "agent_readback_owner", columnNames: ["owner_id"] }],
        foreignKeys: [
          {
            name: "agent_readback_agent_fkey",
            columnNames: ["owner_id", "id"],
            referencedTableName: "agents",
            referencedColumnNames: ["owner_id", "id"],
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
            expression: "voice_id ~ '^[a-zA-Z0-9_.:-]{1,128}$'",
          },
          {
            name: "agent_readback_voice_name_check",
            expression: "length(btrim(voice_name)) BETWEEN 1 AND 100",
          },
        ],
      }),
    );
  }

  /** Removing readback deletes voice selections only. */
  async down(runner: QueryRunner): Promise<void> {
    await runner.dropTable("agent_readback");
  }
}
