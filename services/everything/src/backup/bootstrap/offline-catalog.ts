import { RealmOwner, RealmPeer, realmKey } from "../adapter/realm-owner.js";
import { ReservationPeer } from "../adapter/app-client-reservations.js";
import { FleetControl } from "../adapter/fleet-control.js";
import { FleetOwner } from "../adapter/fleet-owner.js";
import { isAbsolute } from "node:path";
import { releaseCatalog } from "../adapter/release-catalog.js";
import { serveCatalogOwner } from "@everything/persistence/backup-owner";
import { createApplicationDatabase } from "../../persistence/factory/application-database.js";

/** Receive the portable recovery key only over a private pipe from the deployment adapter. */
async function readKey(): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of process.stdin) {
    size += part.length;
    if (size > 64) throw new Error("Invalid key.");
    parts.push(Buffer.from(part));
  }
  const text = Buffer.concat(parts).toString("ascii").trimEnd();
  for (const part of parts) part.fill(0);
  return text;
}

/** Move mapped Everything records between a private frozen snapshot and an encrypted projection.
 * This command has no HTTP entry point. Reconciliation begins after the deployment adapter
 * publishes the restored workspace, data, keys and identity bindings together. */
async function main() {
  const [operation, directory] = process.argv.slice(2);
  const {
    BACKUP_DATABASE_URL: databaseUrl,
    BACKUP_DATABASE_PASSWORD: databasePassword,
    SESSION_ENCRYPTION_KEY: installationKey,
  } = process.env;
  if (
    !databaseUrl ||
    !databasePassword ||
    !installationKey ||
    (operation !== "serve" &&
      (!directory || (operation !== "capture" && operation !== "stage")))
  )
    throw new Error("Invalid operator configuration.");
  const db = createApplicationDatabase({ databaseUrl, databasePassword });
  const socketDirectory = process.env.BACKUP_DATABASE_SOCKET;
  if (socketDirectory) {
    if (!isAbsolute(socketDirectory))
      throw new Error("Invalid private database socket directory.");
    db.setOptions({ host: socketDirectory });
  }
  await db.initialize();
  if (operation === "serve") {
    process.umask(0o077);
    await serveCatalogOwner(
      {
        store: "everything",
        db,
        catalog: (op, key, localSession) =>
          releaseCatalog(db, true, op, key, installationKey, localSession),
      },
      process.env.BACKUP_OWNERS ?? "/run/backup-owners",
      process.env.BACKUP_STAGING ?? "/backup/jobs",
    );
    if (process.env.BACKUP_REALM_URL && process.env.BACKUP_REALM_TOKEN) {
      const peer = new RealmPeer(
        process.env.BACKUP_REALM_URL,
        process.env.BACKUP_REALM_TOKEN,
      );
      const local = realmKey(installationKey, false);
      // The artifact service's backup owner answers which scoped app clients this installation
      // reserved; without it, any scoped client in the realm refuses the transfer.
      const reservations = process.env.BACKUP_APP_CLIENT_RESERVATIONS
        ? new ReservationPeer(process.env.BACKUP_APP_CLIENT_RESERVATIONS)
        : undefined;
      await serveCatalogOwner(
        {
          store: "realm",
          db,
          probe: async () => {
            await peer.snapshot();
          },
          catalog: (_op, key) =>
            new RealmOwner(
              peer,
              process.env.BACKUP_REALM_JOURNAL ?? "/backup/realm-decisions",
              local,
              key ? realmKey(key, true) : undefined,
              reservations,
            ),
        },
        process.env.BACKUP_OWNERS ?? "/run/backup-owners",
        process.env.BACKUP_STAGING ?? "/backup/jobs",
      );
    }
    if (process.env.BACKUP_FLEET_CONTROL) {
      const control = new FleetControl(process.env.BACKUP_FLEET_CONTROL);
      const owner = new FleetOwner(
        control,
        process.env.BACKUP_FLEET_JOURNAL ?? "/backup/fleet-decisions",
      );
      await serveCatalogOwner(
        {
          store: "fleet-definitions",
          db,
          probe: async () => {
            await control.snapshot();
          },
          catalog: () => owner,
        },
        process.env.BACKUP_OWNERS ?? "/run/backup-owners",
        process.env.BACKUP_STAGING ?? "/backup/jobs",
      );
    }
    return;
  }
  if (!directory || (operation !== "capture" && operation !== "stage"))
    throw new Error("Invalid command.");
  try {
    const text = await readKey();
    const catalog = releaseCatalog(db, false, operation, text, installationKey);
    await catalog[operation](directory);
  } finally {
    await db.destroy();
  }
}

main().catch(() => {
  process.stderr.write(
    "The isolated workspace database could not be transferred.\n",
  );
  process.exit(1);
});
