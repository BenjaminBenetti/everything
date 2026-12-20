import {
  Table,
  TableUnique,
  type MigrationInterface,
  type QueryRunner,
} from "typeorm";

/** Introduce shared channels alongside the single direct conversation for each teammate. */
export class Channels1793923200000 implements MigrationInterface {
  /** Both membership references include owner_id so a foreign teammate cannot be attached. */
  async up(runner: QueryRunner): Promise<void> {
    await runner.createUniqueConstraint(
      "agents",
      new TableUnique({
        name: "agents_owner_id_key",
        columnNames: ["owner_id", "id"],
      }),
    );
    await runner.createTable(
      new Table({
        name: "channels",
        columns: [
          {
            name: "id",
            type: "uuid",
            isPrimary: true,
            primaryKeyConstraintName: "channels_pkey",
          },
          { name: "owner_id", type: "text" },
          { name: "name", type: "text" },
          { name: "follow_up_limit", type: "integer", default: 128 },
          { name: "revision", type: "uuid" },
          { name: "created_at", type: "timestamptz", default: "now()" },
        ],
        uniques: [
          { name: "channels_owner_id_key", columnNames: ["owner_id", "id"] },
        ],
        checks: [
          {
            name: "channels_name_check",
            expression: "length(btrim(name)) BETWEEN 1 AND 80",
          },
          {
            name: "channels_follow_up_limit_check",
            expression: "follow_up_limit BETWEEN 0 AND 512",
          },
        ],
      }),
    );
    await runner.createTable(
      new Table({
        name: "channel_members",
        columns: [
          {
            name: "id",
            type: "uuid",
            isPrimary: true,
            primaryKeyConstraintName: "channel_members_pkey",
          },
          { name: "owner_id", type: "text" },
          { name: "channel_id", type: "uuid" },
          { name: "agent_id", type: "uuid" },
          { name: "position", type: "integer", isNullable: true },
          { name: "created_at", type: "timestamptz", default: "now()" },
        ],
        indices: [{ name: "channel_members_agent", columnNames: ["agent_id"] }],
        uniques: [
          {
            name: "channel_members_pair_key",
            columnNames: ["channel_id", "agent_id"],
          },
          {
            name: "channel_members_order_key",
            columnNames: ["channel_id", "position"],
          },
        ],
        foreignKeys: [
          {
            name: "channel_members_channel_fkey",
            columnNames: ["owner_id", "channel_id"],
            referencedTableName: "channels",
            referencedColumnNames: ["owner_id", "id"],
            onDelete: "CASCADE",
          },
          {
            name: "channel_members_agent_fkey",
            columnNames: ["owner_id", "agent_id"],
            referencedTableName: "agents",
            referencedColumnNames: ["owner_id", "id"],
            onDelete: "CASCADE",
          },
        ],
        checks: [
          {
            name: "channel_members_position_check",
            expression: "position >= 0",
          },
        ],
      }),
    );
    await runner.createTable(
      new Table({
        name: "channel_messages",
        columns: [
          {
            name: "id",
            type: "uuid",
            isPrimary: true,
            primaryKeyConstraintName: "channel_messages_pkey",
          },
          { name: "owner_id", type: "text" },
          { name: "channel_id", type: "uuid" },
          {
            name: "sequence",
            type: "bigint",
            isGenerated: true,
            generationStrategy: "identity",
            generatedIdentity: "ALWAYS",
          },
          { name: "sender_id", type: "uuid", isNullable: true },
          { name: "sender_name", type: "text", isNullable: true },
          { name: "sender_avatar_id", type: "text", isNullable: true },
          { name: "text", type: "text" },
          { name: "created_at", type: "timestamptz", default: "now()" },
        ],
        foreignKeys: [
          {
            name: "channel_messages_channel_fkey",
            columnNames: ["owner_id", "channel_id"],
            referencedTableName: "channels",
            referencedColumnNames: ["owner_id", "id"],
            onDelete: "CASCADE",
          },
        ],
        indices: [
          {
            name: "channel_messages_history",
            columnNames: ["channel_id", "sequence"],
          },
        ],
        uniques: [
          { name: "channel_messages_sequence_key", columnNames: ["sequence"] },
        ],
        checks: [
          {
            name: "channel_messages_text_check",
            expression: "length(text) BETWEEN 1 AND 32000",
          },
          {
            name: "channel_messages_sender_check",
            expression:
              "(sender_id IS NULL AND sender_name IS NULL AND sender_avatar_id IS NULL) OR (sender_id IS NOT NULL AND sender_name IS NOT NULL AND length(sender_name) BETWEEN 1 AND 80 AND sender_avatar_id IS NOT NULL AND sender_avatar_id IN ('avatar-01', 'avatar-02', 'avatar-03', 'avatar-04', 'avatar-05', 'avatar-06', 'avatar-07', 'avatar-08', 'avatar-09', 'avatar-10', 'avatar-11', 'avatar-12', 'avatar-13', 'avatar-14', 'avatar-15', 'avatar-16', 'avatar-17', 'avatar-18', 'avatar-19', 'avatar-20', 'avatar-21', 'avatar-22', 'avatar-23', 'avatar-24', 'avatar-25', 'avatar-26', 'avatar-27', 'avatar-28', 'avatar-29', 'avatar-30', 'avatar-31', 'avatar-32', 'avatar-33', 'avatar-34', 'avatar-35', 'avatar-36', 'avatar-37', 'avatar-38', 'avatar-39', 'avatar-40', 'avatar-41', 'avatar-42', 'avatar-43', 'avatar-44', 'avatar-45', 'avatar-46', 'avatar-47', 'avatar-48', 'avatar-49', 'avatar-50', 'avatar-51', 'avatar-52', 'avatar-53', 'avatar-54', 'avatar-55', 'avatar-56', 'avatar-57', 'avatar-58', 'avatar-59', 'avatar-60', 'avatar-61', 'avatar-62', 'avatar-63', 'avatar-64'))",
          },
        ],
      }),
    );
  }

  /** Explicit rollback destroys channel records. The existing direct conversations are untouched. */
  async down(runner: QueryRunner): Promise<void> {
    await runner.dropTable("channel_messages");
    await runner.dropTable("channel_members");
    await runner.dropTable("channels");
    await runner.dropUniqueConstraint("agents", "agents_owner_id_key");
  }
}
