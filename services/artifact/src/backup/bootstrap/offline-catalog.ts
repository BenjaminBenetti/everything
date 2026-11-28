import { isAbsolute } from "node:path";
import { PostgresCatalog } from "@everything/persistence/backup";
import { createArtifactDatabase } from "../../persistence/factory/artifact-database.js";

/** Deployment-only command for a frozen catalog or a disposable, previously migrated shadow.
 * The storage driver owns the image/content closure, capability values, app databases and PVCs. */
async function main() {
  const [operation, directory] = process.argv.slice(2);
  const { BACKUP_DATABASE_URL: databaseUrl, BACKUP_DATABASE_PASSWORD: databasePassword } = process.env;
  if (!directory || !databaseUrl || !databasePassword || (operation !== "capture" && operation !== "stage"))
    throw new Error("Invalid operator configuration.");
  const db = createArtifactDatabase({ databaseUrl, databasePassword });
  const socketDirectory = process.env.BACKUP_DATABASE_SOCKET;
  if (socketDirectory) {
    if (!isAbsolute(socketDirectory)) throw new Error("Invalid private database socket directory.");
    db.setOptions({ host: socketDirectory });
  }
  await db.initialize();
  try {
    const catalog = new PostgresCatalog(db, {
      migrations: "artifact_migrations",
      exclude: ["view_grants", "view_sessions", "view_passes"],
      tables: [
        { name: "artifacts" }, { name: "artifact_revisions" },
        { name: "artifact_builds", regenerateHash: "source_token_hash" },
        { name: "artifact_deployments" }, { name: "app_api_keys" },
        { name: "credential_records" }, { name: "app_credential_generations" },
        { name: "app_credential_bindings" },
      ],
    });
    await catalog[operation](directory);
  } finally {
    await db.destroy();
  }
}

main().catch(() => {
  process.stderr.write("The isolated app database could not be transferred.\n");
  process.exitCode = 1;
});
