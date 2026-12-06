import { randomUUID } from "node:crypto";
import type { QueryRunner } from "typeorm";
import type {
  CatalogTable,
  DeferredLayout,
} from "@everything/persistence/backup";
import type { ReleaseCommitment } from "../interface/app-api-readiness.js";
import { AppApiClientBindings1796515200000 } from "../../persistence/migration/1796515200000-app-api-client-bindings.js";
import { scopedClientFenceTransactionSql } from "../service/scoped-client-fence.js";

/** The deferred migration, which the service runs only once it adopts scoped app clients. */
export const appApiClientMigration = new AppApiClientBindings1796515200000();

/** Its name, as the migrations table records it. */
export const appApiClientMigrationName = AppApiClientBindings1796515200000.name;

/** Serializes every adoption of the table: the service's own and a restore's. */
export const appApiClientLockSql =
  "SELECT pg_advisory_xact_lock(hashtext('everything.app_api_client_bindings'))";

/** The states a binding can be saved in, and nothing else. */
const states = new Set(["pending", "active", "revoked", "deleting"]);

/**
 * An app's binding as a backup carries it: the intent that the app has Everything API access through
 * a scoped client, never the client itself. Keycloak's ID and the service account it signs tokens for
 * belong to the installation that made them, so each capture and restore replaces them: a pending
 * binding under a new reserved ID, which the destination provisions itself, and a deletion record
 * without one. Revoked bindings, whose clients are gone, are not saved.
 */
export const appApiClientTable: CatalogTable = {
  name: "app_api_client_bindings",
  savedRecord: (document) =>
    (JSON.parse(document) as { state?: unknown }).state !== "revoked",
  transform: async (document) => {
    const row = JSON.parse(document) as Record<string, unknown>;
    if (typeof row.state !== "string" || !states.has(row.state))
      throw new Error("Unsupported app API client state.");
    const deleting = row.state === "deleting";
    return JSON.stringify({
      ...row,
      keycloak_id: deleting ? null : randomUUID(),
      subject: null,
      state: deleting || row.state === "revoked" ? row.state : "pending",
    });
  },
};

/**
 * The same table, keys, and checks as the migration, as a transaction-local copy that refers to the
 * transaction-local copy of `artifacts`, for previewing a restore into a database without the table.
 */
const previewSql = `CREATE TEMP TABLE app_api_client_bindings (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  artifact_id uuid NOT NULL UNIQUE REFERENCES pg_temp.artifacts (id) ON DELETE CASCADE,
  client_id text NOT NULL,
  keycloak_id uuid UNIQUE,
  subject text UNIQUE,
  generation integer NOT NULL,
  state text NOT NULL,
  CONSTRAINT app_api_client_bindings_state_check CHECK (${AppApiClientBindings1796515200000.stateCheck}),
  CONSTRAINT app_api_client_bindings_generation_check CHECK (${AppApiClientBindings1796515200000.generationCheck}),
  CONSTRAINT app_api_client_bindings_client_check CHECK (${AppApiClientBindings1796515200000.clientCheck})
) ON COMMIT DROP`;

/**
 * Create the table and record its migration in a restore's transaction, under the adoption lock. The
 * catalog found the database without it in the restore's snapshot; if the service adopted it since,
 * creating it again fails and the restore changes nothing.
 */
async function adoptForRestore(runner: QueryRunner): Promise<void> {
  const [fence] = (await runner.query(scopedClientFenceTransactionSql)) as {
    taken: boolean;
  }[];
  if (!fence?.taken) throw new AppApiClientAdoptionRefused("revert");
  await runner.query(appApiClientLockSql);
  // The catalog's transaction lists pg_catalog first, which would make it the target of the
  // migration's unqualified CREATE TABLE. Unlisted, pg_catalog is still searched first for names,
  // so only where new objects go changes, and only for the migration.
  await runner.query("SET LOCAL search_path = public");
  await appApiClientMigration.up(runner);
  await runner.query("SET LOCAL search_path = pg_catalog, public");
  await runner.query(
    `INSERT INTO public.artifact_migrations ("timestamp", name) VALUES ($1, $2)`,
    [AppApiClientBindings1796515200000.timestamp, appApiClientMigrationName],
  );
}

/**
 * Thrown when a restore would adopt the table before this installation's release is committed, or
 * while an administrator's revert keeps it away for a rollback.
 */
export class AppApiClientAdoptionRefused extends Error {
  /** Explain what to wait for; the backup itself is fine. */
  constructor(readonly reason: "release" | "revert" = "release") {
    super(
      reason === "release"
        ? "This backup includes apps' Everything API access, which this installation can restore only once its upgrade has finished. Restore it again then."
        : "This backup includes apps' Everything API access, which this installation can't restore while an administrator is reverting it for a rollback. Restore it again once the rollback has finished.",
    );
    this.name = "AppApiClientAdoptionRefused";
  }
}

/**
 * The artifact catalog's deferred layout. A restore adopts the table only for a disposable operator
 * database, or once `release` says the release that ships it is committed, so a failed upgrade's
 * rollback never finds it.
 */
export function appApiClientLayout(
  release?: ReleaseCommitment,
): DeferredLayout {
  return {
    migration: appApiClientMigrationName,
    tables: [appApiClientTable],
    preview: async (runner) => {
      await runner.query(previewSql);
    },
    activate: async (runner, isolated) => {
      if (!isolated && !(await release?.committed()))
        throw new AppApiClientAdoptionRefused();
      await adoptForRestore(runner);
    },
  };
}
