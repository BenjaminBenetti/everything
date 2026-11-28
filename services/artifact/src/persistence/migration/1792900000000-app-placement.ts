import type { MigrationInterface, QueryRunner } from "typeorm";

/** Pin existing releases and builds to the cluster that already owns their resources. */
export class AppPlacement1792900000000 implements MigrationInterface {
  private readonly tables = [
    "artifacts",
    "artifact_builds",
    "artifact_deployments",
    "artifact_revisions",
  ];

  async up(runner: QueryRunner): Promise<void> {
    for (const table of this.tables)
      await runner.query(
        `ALTER TABLE "${table}" ADD COLUMN target_id text NOT NULL DEFAULT 'local'`,
      );
    await runner.query(
      "ALTER TABLE artifacts ADD COLUMN retiring_target_id text, ADD COLUMN site_index text",
    );
    await runner.query(`CREATE TABLE artifact_static_releases (
      id uuid PRIMARY KEY, owner_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
      artifact_id uuid NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE, release integer NOT NULL,
      revision integer NOT NULL, target_id text NOT NULL, site_index text, UNIQUE(artifact_id,release)
    )`);
    await runner.query(`INSERT INTO artifact_static_releases(id, owner_id, created_at, artifact_id, release, revision, target_id)
      SELECT gen_random_uuid(), owner_id, updated_at, id, release, live_revision, 'local'
      FROM artifacts WHERE kind = 'static' AND live_revision IS NOT NULL`);
    await runner.query(
      "CREATE TABLE app_deployment_selection (id text PRIMARY KEY CHECK (id = 'installation'), target_id text NOT NULL)",
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    for (const table of [
      ...this.tables,
      "artifact_static_releases",
      "app_deployment_selection",
    ])
      if (
        (
          await runner.query(
            `SELECT 1 FROM "${table}" WHERE target_id <> 'local' LIMIT 1`,
          )
        ).length
      )
        throw new Error(
          "Retire remote app resources and history before reverting placement.",
        );
    if (
      (
        await runner.query(
          "SELECT 1 FROM artifacts WHERE retiring_target_id IS NOT NULL LIMIT 1",
        )
      ).length
    )
      throw new Error(
        "Finish cross-cluster cleanup before reverting placement.",
      );
    await runner.query(
      "ALTER TABLE artifacts DROP COLUMN retiring_target_id, DROP COLUMN site_index",
    );
    await runner.query("DROP TABLE artifact_static_releases");
    await runner.query("DROP TABLE app_deployment_selection");
    for (const table of this.tables)
      await runner.query(`ALTER TABLE "${table}" DROP COLUMN target_id`);
  }
}
