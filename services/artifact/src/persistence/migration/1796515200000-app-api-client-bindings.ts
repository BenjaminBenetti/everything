import { Table, type MigrationInterface, type QueryRunner } from "typeorm";

/**
 * Record which Keycloak client acts for each app given the Everything API without protocol mappers
 * of its own. Existing apps' clients, which carry their own mappers, get no row and keep working as
 * before.
 *
 * Unlike the service's other migrations, this one is not registered with the data source, so it does
 * not run when the service starts. The service adopts it only once the release that ships it is
 * committed, the services that read or back up scoped clients run versions that do, and an app needs
 * one (AppApiActivation); a restore of a backup that has the table adopts it in the restore's own
 * transaction (appApiClientLayout). Until then the database is exactly what the previous release
 * expects, so an upgrade that fails and rolls back leaves its Settings backup working.
 */
export class AppApiClientBindings1796515200000 implements MigrationInterface {
  /** When the migration was written, as the migrations table records it. */
  static readonly timestamp = 1796515200000;
  /** Known states; only active ones have a subject; only deletion records may lack a Keycloak ID. */
  static readonly stateCheck =
    "state IN ('pending', 'active', 'revoked', 'deleting') AND (state <> 'active' OR subject IS NOT NULL) AND (state = 'deleting' OR keycloak_id IS NOT NULL)";
  static readonly generationCheck = "generation >= 1";
  /** The client ID is the app's, and a subject is never empty. */
  static readonly clientCheck =
    "client_id = 'everything-app-' || artifact_id::text AND subject <> ''";

  /** Create one record per app, deleted with its app; Keycloak IDs and subjects are unique. */
  async up(runner: QueryRunner): Promise<void> {
    await runner.createTable(
      new Table({
        name: "app_api_client_bindings",
        columns: [
          { name: "id", type: "uuid", isPrimary: true },
          { name: "owner_id", type: "text" },
          { name: "created_at", type: "timestamptz", default: "now()" },
          { name: "artifact_id", type: "uuid", isUnique: true },
          { name: "client_id", type: "text" },
          {
            name: "keycloak_id",
            type: "uuid",
            isUnique: true,
            isNullable: true,
          },
          { name: "subject", type: "text", isUnique: true, isNullable: true },
          { name: "generation", type: "integer" },
          { name: "state", type: "text" },
        ],
        foreignKeys: [
          {
            columnNames: ["artifact_id"],
            referencedTableName: "artifacts",
            referencedColumnNames: ["id"],
            onDelete: "CASCADE",
          },
        ],
        checks: [
          {
            name: "app_api_client_bindings_state_check",
            expression: AppApiClientBindings1796515200000.stateCheck,
          },
          {
            name: "app_api_client_bindings_generation_check",
            expression: AppApiClientBindings1796515200000.generationCheck,
          },
          {
            name: "app_api_client_bindings_client_check",
            expression: AppApiClientBindings1796515200000.clientCheck,
          },
        ],
      }),
    );
  }

  /**
   * Remove the records. Only safe while no app has a scoped client: their tokens would stop being
   * accepted and their clients would no longer be recognized. AppApiActivation.revert checks that.
   */
  async down(runner: QueryRunner): Promise<void> {
    await runner.dropTable("app_api_client_bindings");
  }
}
