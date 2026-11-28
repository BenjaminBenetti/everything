import { isAbsolute } from "node:path";
import { hkdfSync } from "node:crypto";
import { PostgresCatalog } from "@everything/persistence/backup";
import { SessionCipher } from "@everything/security/session-cipher";
import { createApplicationDatabase } from "../../persistence/factory/application-database.js";
import { transferKey, transferProvider } from "../adapter/portable-credentials.js";

/** Receive the portable recovery key only over a private pipe from the deployment adapter. */
async function portableCipher(): Promise<SessionCipher> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of process.stdin) {
    size += part.length;
    if (size > 64) throw new Error("Invalid key.");
    parts.push(Buffer.from(part));
  }
  const text = Buffer.concat(parts).toString("ascii").trimEnd();
  const root = Buffer.from(text, "base64url");
  if (root.length !== 32 || root.toString("base64url") !== text) throw new Error("Invalid key.");
  const key = Buffer.from(hkdfSync("sha256", root, Buffer.alloc(0), "Everything portable catalog fields v1", 32));
  try {
    return new SessionCipher(key.toString("base64"));
  } finally {
    root.fill(0);
    key.fill(0);
    for (const part of parts) part.fill(0);
  }
}

/** Move mapped Everything records between a private frozen snapshot and an encrypted projection.
 * This command has no HTTP entry point. Reconciliation begins after the deployment adapter
 * publishes the restored workspace, data, keys and identity bindings together. */
async function main() {
  const [operation, directory] = process.argv.slice(2);
  const { BACKUP_DATABASE_URL: databaseUrl, BACKUP_DATABASE_PASSWORD: databasePassword,
    SESSION_ENCRYPTION_KEY: installationKey } = process.env;
  if (!directory || !databaseUrl || !databasePassword || !installationKey || (operation !== "capture" && operation !== "stage"))
    throw new Error("Invalid operator configuration.");
  const local = new SessionCipher(installationKey);
  const portable = await portableCipher();
  const source = operation === "capture" ? local : portable;
  const target = operation === "capture" ? portable : local;
  const db = createApplicationDatabase({ databaseUrl, databasePassword });
  const socketDirectory = process.env.BACKUP_DATABASE_SOCKET;
  if (socketDirectory) {
    if (!isAbsolute(socketDirectory)) throw new Error("Invalid private database socket directory.");
    db.setOptions({ host: socketDirectory });
  }
  await db.initialize();
  try {
    const catalog = new PostgresCatalog(db, {
      migrations: "everything_migrations",
      exclude: ["browser_sessions"],
      tables: [
        { name: "agents" }, { name: "messages", sequence: "sequence" }, { name: "attachments" },
        { name: "general_settings" }, { name: "workspace_interactions" }, { name: "updates", sequence: "sequence" },
        { name: "agent_jobs" }, { name: "agent_job_runs" },
        { name: "keys", transform: async doc => JSON.stringify(await transferKey(JSON.parse(doc), source, target)) },
        { name: "provider_connections", transform: async doc => JSON.stringify(await transferProvider(JSON.parse(doc), source, target)) },
      ],
    });
    await catalog[operation](directory);
  } finally {
    await db.destroy();
  }
}

main().catch(() => {
  process.stderr.write("The isolated workspace database could not be transferred.\n");
  process.exitCode = 1;
});
