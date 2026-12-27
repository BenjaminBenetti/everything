import {
  Table,
  TableUnique,
  type MigrationInterface,
  type QueryRunner,
} from "typeorm";

/** Only a new save can authorize sending actions to a model. Leave all existing voices off. */
export class ReadbackRewrite1794096000000 implements MigrationInterface {
  /** Bind the opt-in to its owner, teammate and specific save, including on catalog restore. */
  async up(runner: QueryRunner): Promise<void> {
    await runner.createUniqueConstraint(
      "agent_readback",
      new TableUnique({
        name: "agent_readback_revision_key",
        columnNames: ["owner_id", "id", "revision"],
      }),
    );
    const tableName = "agent_readback_rewrite";
    // TypeORM puts the primary key first in the owning one-to-one constraint.
    const relationColumns = ["id", "owner_id", "revision"];
    await runner.createTable(
      new Table({
        name: tableName,
        columns: [
          {
            name: "id",
            type: "uuid",
            isPrimary: true,
            primaryKeyConstraintName: "agent_readback_rewrite_pkey",
          },
          { name: "owner_id", type: "text" },
          { name: "revision", type: "uuid" },
          { name: "created_at", type: "timestamptz", default: "now()" },
        ],
        uniques: [
          {
            name: runner.dataSource.namingStrategy.relationConstraintName(
              tableName,
              relationColumns,
            ),
            columnNames: relationColumns,
          },
        ],
        foreignKeys: [
          {
            name: "agent_readback_rewrite_voice_fkey",
            columnNames: ["owner_id", "id", "revision"],
            referencedTableName: "agent_readback",
            referencedColumnNames: ["owner_id", "id", "revision"],
            onDelete: "CASCADE",
          },
        ],
      }),
    );
  }

  /** Rolling back forgets all opt-ins without removing any voice. */
  async down(runner: QueryRunner): Promise<void> {
    await runner.dropTable("agent_readback_rewrite");
    await runner.dropUniqueConstraint(
      "agent_readback",
      "agent_readback_revision_key",
    );
  }
}
