import type { DataSource } from "typeorm";
import { serializableTransaction } from "@everything/persistence/transaction";
import type {
  AppRetirement,
  Retirement,
} from "../../artifact/interface/app-retirement.js";
import type { ArtifactAuthor } from "@everything/artifact-contracts";
import type { Artifact } from "../../artifact/model/artifact.js";
import { PostgresArtifactRepository } from "../../artifact/repository/postgres-artifact-repository.js";
import { recordDeletion } from "../../capability/repository/postgres-app-api-client-binding-repository.js";
import {
  appApiClientLockSql,
  appApiClientMigrationName,
} from "../../capability/schema/app-api-client-layout.js";

/**
 * Retire an app in one serializable PostgreSQL transaction, so a deletion interrupted at any point
 * leaves either the app as it was or the app unpublished with its deletion recorded, never an
 * unpublished app whose scoped client is still accepted.
 */
export class PostgresAppRetirement implements AppRetirement {
  /** Bind the app service's database. */
  constructor(private readonly database: Pick<DataSource, "manager">) {}

  /** Retire the app; the table's adoption and revert wait for this, and this for them. */
  retire(
    artifact: Artifact,
    unpublish: boolean,
    actor: ArtifactAuthor,
  ): Promise<Retirement> {
    const scope = { ownerId: artifact.ownerId, artifactId: artifact.id };
    return serializableTransaction(this.database.manager, async (manager) => {
      await manager.query(appApiClientLockSql);
      let stored = artifact;
      if (unpublish) {
        const retired = await new PostgresArtifactRepository(manager).update(
          { ownerId: artifact.ownerId },
          artifact.id,
          { running: false, liveDeployment: null, updatedBy: actor },
        );
        if (!retired)
          throw new Error("The app changed while it was being deleted");
        stored = retired;
      }
      const recorded = await adopted(manager);
      if (recorded) await recordDeletion(manager, scope);
      return { artifact: stored, started: unpublish || recorded };
    });
  }
}

/** Whether the installation has adopted scoped app clients; a half-adopted layout is refused. */
async function adopted(
  manager: Pick<DataSource["manager"], "query">,
): Promise<boolean> {
  const [row] = (await manager.query(
    `SELECT to_regclass('public.app_api_client_bindings') IS NOT NULL AS present,
      EXISTS (SELECT 1 FROM public.artifact_migrations WHERE name = $1) AS recorded`,
    [appApiClientMigrationName],
  )) as { present: boolean; recorded: boolean }[];
  if (!row || row.present !== row.recorded)
    throw new Error("The app API client table needs review");
  return row.present;
}
