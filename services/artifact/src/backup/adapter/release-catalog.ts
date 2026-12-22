import { PostgresCatalog } from "@everything/persistence/backup";
import type { DataSource } from "typeorm";
import type { ReleaseCommitment } from "../../capability/interface/app-api-readiness.js";
import { appApiClientLayout } from "../../capability/schema/app-api-client-layout.js";
import {
  effectiveDeploymentCapabilities,
  type Deployment,
} from "../../deployment/model/deployment.js";
import { DeploymentMemory1797206400000 } from "../../persistence/migration/1797206400000-deployment-memory.js";
import { DeploymentCpu1797292800000 } from "../../persistence/migration/1797292800000-deployment-cpu.js";
import { ThreadResetPermission1797379200000 } from "../../persistence/migration/1797379200000-thread-reset-permission.js";

/** Preserve enabled capabilities on capture and import without adding columns to older layouts. */
async function portableDeployment(document: string): Promise<string> {
  const row = JSON.parse(document) as {
    capabilities: Deployment["capabilities"];
    thread_reset_allowed?: boolean;
  };
  const capabilities = effectiveDeploymentCapabilities(
    row.capabilities,
    row.thread_reset_allowed,
  );
  if (capabilities.length === row.capabilities.length) return document;
  return JSON.stringify({ ...row, capabilities });
}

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
        { name: "artifact_deployments", transform: portableDeployment },
        { name: "app_api_keys" },
        { name: "credential_records" },
        { name: "app_credential_generations" },
        { name: "app_credential_bindings" },
      ],
      deferred: appApiClientLayout(commitment),
      columnAdditions: [
        {
          migration: ThreadResetPermission1797379200000.name,
          table: "artifact_deployments",
          columns: ["thread_reset_allowed"],
        },
        {
          migration: DeploymentCpu1797292800000.name,
          table: "artifact_deployments",
          columns: ["cpu_request_milli", "cpu_limit_milli"],
        },
        {
          migration: DeploymentMemory1797206400000.name,
          table: "artifact_deployments",
          columns: ["memory_request_mi", "memory_limit_mi"],
        },
      ],
    },
    release ? "artifact" : undefined,
  );
}
