import type { DataSource, QueryRunner } from "typeorm";
import { everythingAppClientId } from "@everything/artifact-contracts/everything-api";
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
import { ScopedClientFence, type HeldFence } from "./scoped-client-fence.js";

/** Keycloak's side of a revert: listing scoped clients exactly, and removing never-accepted ones. */
export interface ScopedClientCleanup {
  /** Delete the scoped client with this Keycloak ID if it is the app's; absence succeeds. */
  removeScoped(appId: string, keycloakId: string): Promise<void>;
  /** Every client in the realm with the shape of a scoped app client: its Keycloak and client IDs. */
  scopedClients(): Promise<readonly ScopedClientIdentity[]>;
}

/** A scoped client's identity in Keycloak. */
export interface ScopedClientIdentity {
  readonly id: string;
  readonly clientId: string;
}

/** Keycloak's `everything-app-api` client scope, checked exactly before any app depends on it. */
export interface AppApiScopeCheck {
  /** Refuse with AppApiNotReadyError("scope") unless the scope is the one Everything installs. */
  requireAppApiScope(): Promise<void>;
}

/** What a revert found and did. */
export type RevertOutcome =
  /** The table was never adopted: the previous release's formats are untouched. */
  | { readonly state: "not-activated" }
  /** The table, and the clients its bindings never or no longer accepted, were removed. */
  | { readonly state: "reverted"; readonly removedClients: number }
  /** Nothing changed: another revert or a change to an app's client holds them, or a backup does. */
  | { readonly state: "refused"; readonly reason: "busy" | "maintenance" }
  /** Nothing changed, because apps still use scoped clients or Keycloak has unrecorded ones. */
  | {
      readonly state: "refused";
      readonly reason: "clients";
      readonly active: number;
      readonly deleting: number;
      readonly unrecordedClients: number;
    };

/**
 * A revert's outcome and, unless it was refused, the fence it still holds: no app gets a scoped client,
 * so nothing adopts the table again, until the fence is released or its process ends.
 */
export interface Revert {
  readonly outcome: RevertOutcome;
  readonly fence?: HeldFence;
}

/**
 * When this installation adopts scoped app clients. Their table is created lazily, the first time an
 * app needs a scoped client, and only once the release that ships them is committed, the live
 * Everything and Keycloak backup provider both run versions that read and back them up, and Keycloak's
 * client scope is exactly Everything's. Until then every format the previous release checks is
 * unchanged, so a failed upgrade's rollback keeps its Settings backup working. Every later new client
 * re-checks the readers and the scope, never the release.
 */
export class AppApiActivation {
  // ===========================================
  // Construction
  // ===========================================

  /** Bind the service's database and the checks of the live release, readers, and client scope. */
  constructor(
    private readonly database: Pick<
      DataSource,
      "query" | "transaction" | "createQueryRunner"
    >,
    private readonly release: ReleaseCommitment,
    private readonly everything: ScopedClientReader,
    private readonly keycloak: ScopedClientReader,
    private readonly scope: AppApiScopeCheck,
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
   * adopting the table the first time. The client scope is read exactly before the table is created.
   * Nothing is changed when this refuses.
   */
  async requireIssuance(): Promise<void> {
    const activated = await this.activated();
    if (!activated && !(await this.release.committed()))
      throw new AppApiNotReadyError("release");
    if (!(await this.everything.supports()))
      throw new AppApiNotReadyError("reader");
    if (!(await this.keycloak.supports()))
      throw new AppApiNotReadyError("backup");
    await this.scope.requireAppApiScope();
    if (!activated)
      await this.database.transaction(async (manager) => {
        const runner = manager.queryRunner;
        if (!runner) throw new Error("Expected a transaction");
        await adopt(runner);
      });
  }

  /**
   * Return to the previous release's layout, for rolling back after this release adopted the table.
   * First, changing nothing, it takes the scoped client fence, so no change to an app's client is in
   * flight or can start, and checks every reason to refuse: a backup's hold; an app whose scoped
   * client was accepted or is being deleted; and any scoped client in Keycloak that no binding records
   * under the same Keycloak and client IDs. Only then are the clients of pending and revoked bindings,
   * never or no longer accepted, deleted, and the table dropped, in one transaction that holds the
   * adoption lock and the table's lock. Idempotent. Unless refused, the fence stays held, by the
   * returned connection, so nothing adopts the table again until the rollback replaces this release.
   */
  async revert(
    keycloak: ScopedClientCleanup,
    maintenance: () => Promise<boolean>,
  ): Promise<Revert> {
    const fence = await ScopedClientFence.exclusive(this.database);
    if (!fence) return { outcome: { state: "refused", reason: "busy" } };
    try {
      const outcome = await this.revertHeld(keycloak, maintenance);
      if (outcome.state === "refused") {
        await fence.release();
        return { outcome };
      }
      return { outcome, fence };
    } catch (error) {
      await fence.release();
      throw error;
    }
  }

  // ===========================================
  // Revert
  // ===========================================

  /** The revert itself, while holding the fence. */
  private async revertHeld(
    keycloak: ScopedClientCleanup,
    maintenance: () => Promise<boolean>,
  ): Promise<RevertOutcome> {
    if (await maintenance()) return { state: "refused", reason: "maintenance" };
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
      const recorded = new Map(
        rows.flatMap((row) =>
          row.keycloak_id
            ? [[row.keycloak_id, everythingAppClientId(row.artifact_id)]]
            : [],
        ),
      );
      const unrecordedClients = (await keycloak.scopedClients()).filter(
        (client) => recorded.get(client.id) !== client.clientId,
      ).length;
      if (active || deleting || unrecordedClients)
        return {
          state: "refused",
          reason: "clients",
          active,
          deleting,
          unrecordedClients,
        } as const;
      // A backup may have begun meanwhile; it is checked again just before anything is deleted.
      if (await maintenance())
        return { state: "refused", reason: "maintenance" } as const;
      let removedClients = 0;
      for (const row of rows)
        if (row.keycloak_id) {
          await keycloak.removeScoped(row.artifact_id, row.keycloak_id);
          removedClients++;
        }
      await appApiClientMigration.down(runner);
      await runner.query(
        "DELETE FROM public.artifact_migrations WHERE name = $1",
        [appApiClientMigrationName],
      );
      return { state: "reverted", removedClients } as const;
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
