import type { MigrationInterface, QueryRunner } from "typeorm";

/** Persist each release's memory settings, including the former fixed values for older releases. */
export class DeploymentMemory1797206400000 implements MigrationInterface {
  /** Defaults also apply to older writers and restores that omit both columns. */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE artifact_deployments
        ADD COLUMN memory_request_mi integer NOT NULL DEFAULT 128,
        ADD COLUMN memory_limit_mi integer NOT NULL DEFAULT 512,
        ADD CONSTRAINT artifact_deployments_memory_check CHECK (
          memory_request_mi >= 1 AND memory_request_mi <= memory_limit_mi AND memory_limit_mi <= 65536
        )
    `);
  }

  /** Remove the per-release settings and their check on an explicit schema rollback. */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE artifact_deployments
        DROP COLUMN memory_request_mi,
        DROP COLUMN memory_limit_mi
    `);
  }
}
