import type { DataSource, QueryRunner } from "typeorm";
import { AppApiNotReadyError } from "../error/app-api-client-errors.js";
import type {
  ReleaseCommitment,
  ScopedClientReader,
} from "../interface/app-api-readiness.js";
import {
  appApiClientLockSql,
  appApiClientMigration,
  appApiClientMigrationName,
} from "../schema/app-api-client-layout.js";
import { AppApiClientBindings1796515200000 } from "../../persistence/migration/1796515200000-app-api-client-bindings.js";

/** Keycloak's side of a revert: removing never-accepted clients and counting what remains. */
export interface ScopedClientCleanup {
  /** Delete the scoped client with this Keycloak ID if it is the app's; absence succeeds. */
  removeScoped(appId: string, keycloakId: string): Promise<void>;
  /** How many clients in the realm have the shape of a scoped app client. */
  scopedClientCount(): Promise<number>;
}

/** What a revert found and did. */
export type RevertOutcome =
  /** The table was never adopted: the previous release's formats are untouched. */
  | { readonly state: "not-activated" }
  /** The table, and any never-accepted clients, were removed: the database is the previous layout. */
  | { readonly state: "reverted"; readonly removedPending: number }
  /** Nothing changed, because apps still use scoped clients or Keycloak has unrecorded ones. */
  | {
      readonly state: "refused";
      readonly active: number;
      readonly deleting: number;
      readonly unrecordedClients: number;
    };

/**
 * When this installation adopts scoped app clients. Their table is created lazily, the first time an
 * app needs a scoped client, and only once the release that ships them is committed and the live
 * Everything and Keycloak backup provider both run versions that read and back them up. Until then
 * every format the previous release checks is unchanged, so a failed upgrade's rollback keeps its
 * Settings backup working. Every later new client re-checks the readers, never the release.
 */
export class AppApiActivation {
  // ===========================================
  // Construction
  // ===========================================

  /** Bind the service's database and the checks of the live release and readers. */
  constructor(
    private readonly database: Pick<DataSource, "query" | "transaction">,
    private readonly release: ReleaseCommitment,
    private readonly everything: ScopedClientReader,
    private readonly keycloak: ScopedClientReader,
  ) {}

  // ===========================================
  // Operations
  // ===========================================

  /** Whether the table exists with its migration recorded; a table without the record needs review. */
  async activated(): Promise<boolean> {
    const [row] = (await this.database.query(
      `SELECT to_regclass('public.app_api_client_bindings') IS NOT NULL AS present,
        EXISTS (SELECT 1 FROM public.artifact_migrations WHERE name = $1) AS recorded`,
      [appApiClientMigrationName],
    )) as { present: boolean; recorded: boolean }[];
    if (!row || row.present !== row.recorded)
      throw new Error("The app API client table needs review");
    return row.present;
  }

  /**
   * Refuse, with what the installation waits for, unless a new scoped client may be given out now,
   * adopting the table the first time. Nothing is changed when this refuses.
   */
  async requireIssuance(): Promise<void> {
    const activated = await this.activated();
    if (!activated && !(await this.release.committed()))
      throw new AppApiNotReadyError("release");
    if (!(await this.everything.supports()))
      throw new AppApiNotReadyError("reader");
    if (!(await this.keycloak.supports()))
      throw new AppApiNotReadyError("backup");
    if (!activated)
      await this.database.transaction(async (manager) => {
        const runner = manager.queryRunner;
        if (!runner) throw new Error("Expected a transaction");
        await adopt(runner);
      });
  }

  /**
   * Return to the previous release's layout, for rolling back after this release adopted the table:
   * only while no app's scoped client was ever accepted or is being deleted, and Keycloak has no
   * scoped client the table doesn't record. Pending and revoked clients, never or no longer accepted,
   * are deleted first. Idempotent; holds the adoption lock and the table's lock throughout, so no
   * client can be reserved meanwhile.
   */
  async revert(keycloak: ScopedClientCleanup): Promise<RevertOutcome> {
    if (!(await this.activated())) return { state: "not-activated" };
    return this.database.transaction(async (manager) => {
      const runner = manager.queryRunner;
      if (!runner) throw new Error("Expected a transaction");
      await runner.query("SET LOCAL lock_timeout = '5s'");
      await runner.query(appApiClientLockSql);
      await runner.query(
        "LOCK TABLE public.app_api_client_bindings IN ACCESS EXCLUSIVE MODE",
      );
      const rows = (await runner.query(
        "SELECT artifact_id, keycloak_id, state FROM public.app_api_client_bindings",
      )) as {
        artifact_id: string;
        keycloak_id: string | null;
        state: string;
      }[];
      const active = rows.filter((row) => row.state === "active").length;
      const deleting = rows.filter((row) => row.state === "deleting").length;
      if (active || deleting)
        return { state: "refused", active, deleting, unrecordedClients: 0 };
      for (const row of rows)
        if (row.keycloak_id)
          await keycloak.removeScoped(row.artifact_id, row.keycloak_id);
      const unrecordedClients = await keycloak.scopedClientCount();
      if (unrecordedClients)
        return { state: "refused", active, deleting, unrecordedClients };
      await appApiClientMigration.down(runner);
      await runner.query(
        "DELETE FROM public.artifact_migrations WHERE name = $1",
        [appApiClientMigrationName],
      );
      return { state: "reverted", removedPending: rows.length };
    });
  }
}

/** Create the table and record its migration under the adoption lock, unless that already happened. */
async function adopt(runner: QueryRunner): Promise<void> {
  await runner.query(appApiClientLockSql);
  const [row] = (await runner.query(
    "SELECT EXISTS (SELECT 1 FROM public.artifact_migrations WHERE name = $1) AS recorded",
    [appApiClientMigrationName],
  )) as { recorded: boolean }[];
  if (row?.recorded) return;
  await appApiClientMigration.up(runner);
  await runner.query(
    `INSERT INTO public.artifact_migrations ("timestamp", name) VALUES ($1, $2)`,
    [AppApiClientBindings1796515200000.timestamp, appApiClientMigrationName],
  );
}
