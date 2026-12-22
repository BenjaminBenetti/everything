import type { MigrationInterface, QueryRunner } from "typeorm";

/** Store the owner's approval on exactly one deployment, independently of deployable settings. */
export class ThreadResetPermission1797379200000 implements MigrationInterface {
  /** Existing releases, older writers and historical backups all start without approval. */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE artifact_deployments
        ADD COLUMN thread_reset_allowed boolean NOT NULL DEFAULT false,
        ADD CONSTRAINT artifact_deployments_thread_reset_check CHECK (
          NOT thread_reset_allowed OR capabilities @> '["everything-api","teammate-thread-reset"]'::jsonb
        )
    `);
  }

  /** Rolling back the schema discards every approval. */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query(
      "ALTER TABLE artifact_deployments DROP COLUMN thread_reset_allowed",
    );
  }
}
