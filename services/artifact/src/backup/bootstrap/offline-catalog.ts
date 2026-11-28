import { createArtifactDataDatabase } from "../../database/factory/artifact-data-database.js";
import { AppDatabases } from "../adapter/app-databases.js";
import { isAbsolute } from "node:path";
import { releaseCatalog } from "../adapter/release-catalog.js";
import { serveCatalogOwner } from "@everything/persistence/backup-owner";
import { createArtifactDatabase } from "../../persistence/factory/artifact-database.js";

/** Deployment-only command for a frozen catalog or a disposable, previously migrated shadow.
 * The storage driver owns the image/content closure, capability values, app databases and PVCs. */
async function main() {
  const [operation, directory] = process.argv.slice(2);
  const {
    BACKUP_DATABASE_URL: databaseUrl,
    BACKUP_DATABASE_PASSWORD: databasePassword,
  } = process.env;
  if (
    !databaseUrl ||
    !databasePassword ||
    (operation !== "serve" &&
      (!directory || (operation !== "capture" && operation !== "stage")))
  )
    throw new Error("Invalid operator configuration.");
  const db = createArtifactDatabase({ databaseUrl, databasePassword });
  const socketDirectory = process.env.BACKUP_DATABASE_SOCKET;
  if (socketDirectory) {
    if (!isAbsolute(socketDirectory))
      throw new Error("Invalid private database socket directory.");
    db.setOptions({ host: socketDirectory });
  }
  await db.initialize();
  if (operation === "serve") {
    process.umask(0o077);
    const appData = createArtifactDataDatabase(
      { databaseUrl, databasePassword },
      "artifact_data",
    );
    if (socketDirectory) appData.setOptions({ host: socketDirectory });
    await appData.initialize();
    await serveCatalogOwner(
      {
        store: "app-databases",
        db: appData,
        catalog: () => new AppDatabases(appData, db),
      },
      process.env.BACKUP_OWNERS ?? "/run/backup-owners",
      process.env.BACKUP_STAGING ?? "/backup/jobs",
    );
    await serveCatalogOwner(
      { store: "artifacts", db, catalog: () => releaseCatalog(db, true) },
      process.env.BACKUP_OWNERS ?? "/run/backup-owners",
      process.env.BACKUP_STAGING ?? "/backup/jobs",
    );
    return;
  }
  if (!directory || (operation !== "capture" && operation !== "stage"))
    throw new Error("Invalid command.");
  try {
    const catalog = releaseCatalog(db, false);
    await catalog[operation](directory);
  } finally {
    await db.destroy();
  }
}

main().catch(() => {
  process.stderr.write("The isolated app database could not be transferred.\n");
  process.exit(1);
});
