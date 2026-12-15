import type { MigrationInterface, QueryRunner } from "typeorm";

/** Persist each release's CPU settings in millicores. */
export class DeploymentCpu1797292800000 implements MigrationInterface {
  /** Keep the former runtime quantities for existing releases, older writers and restores. */
  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE artifact_deployments
        ADD COLUMN cpu_request_milli integer NOT NULL DEFAULT 50,
        ADD COLUMN cpu_limit_milli integer NOT NULL DEFAULT 1000,
        ADD CONSTRAINT artifact_deployments_cpu_check CHECK (
          cpu_request_milli >= 1 AND cpu_request_milli <= cpu_limit_milli AND cpu_limit_milli <= 64000
        )
    `);
  }

  /** An explicit schema rollback discards custom CPU settings and their check. */
  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`
      ALTER TABLE artifact_deployments
        DROP COLUMN cpu_request_milli,
        DROP COLUMN cpu_limit_milli
    `);
  }
}
