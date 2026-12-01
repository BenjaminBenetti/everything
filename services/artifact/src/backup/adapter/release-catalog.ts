import { PostgresCatalog } from "@everything/persistence/backup";
import type { DataSource } from "typeorm";

/** Trusted app catalog policy. Only the destination supplies migrations and derived secrets. */
export function releaseCatalog(db: DataSource, release: boolean) {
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
    },
    release ? "artifact" : undefined,
  );
}
