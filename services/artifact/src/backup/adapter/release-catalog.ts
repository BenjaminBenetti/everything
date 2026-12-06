import { PostgresCatalog } from "@everything/persistence/backup";
import type { DataSource } from "typeorm";
import type { ReleaseCommitment } from "../../capability/interface/app-api-readiness.js";
import { appApiClientLayout } from "../../capability/schema/app-api-client-layout.js";

/**
 * Trusted app catalog policy. Only the destination supplies migrations and derived secrets. The app
 * API client table is deferred: a restore adopts it, with an archive that has it, only once `release`
 * says this installation's release is committed; a disposable operator database always may.
 */
export function releaseCatalog(
  db: DataSource,
  release: boolean,
  commitment?: ReleaseCommitment,
) {
  return new PostgresCatalog(
    db,
    {
      migrations: "artifact_migrations",
      exclude: ["view_grants", "view_sessions", "view_passes"],
      tables: [
        { name: "artifacts" },
        { name: "artifact_revisions" },
        { name: "artifact_builds", regenerateHash: "source_token_hash" },
        { name: "artifact_deployments" },
        { name: "app_api_keys" },
        { name: "credential_records" },
        { name: "app_credential_generations" },
        { name: "app_credential_bindings" },
      ],
      deferred: appApiClientLayout(commitment),
    },
    release ? "artifact" : undefined,
  );
}
