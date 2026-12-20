import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import pg from "pg";
import { createApplicationDatabase } from "../../persistence/factory/application-database.js";

/** An opt-in loopback PostgreSQL server. Tests own only their randomly named databases. */
const server = process.env.CHANNELS_TEST_DATABASE_URL;
export const skipDatabase = !server;

/** Create a migrated, disposable source or shadow, optionally at the preceding release. */
export async function channelDatabase(
  context: TestContext,
  role: "source" | "stage" = "source",
  previous = false,
) {
  const address = new URL(server!);
  if (!["127.0.0.1", "localhost"].includes(address.hostname))
    throw new Error("Use an isolated loopback test server.");
  const admin = new pg.Client({ connectionString: server });
  await admin.connect();
  const name = "backup_" + role + "_" + randomUUID().replaceAll("-", "");
  await admin.query(`CREATE DATABASE "${name}"`);
  address.pathname = "/" + name;
  const database = createApplicationDatabase({
    databaseUrl: address.href,
    databasePassword: decodeURIComponent(address.password),
  });
  context.after(async () => {
    if (database.isInitialized) await database.destroy();
    try {
      await admin.query(`DROP DATABASE "${name}"`);
    } finally {
      await admin.end();
    }
  });
  if (previous) {
    const { migrations } = database.options;
    const last = Array.isArray(migrations) ? migrations.at(-1) : undefined;
    if (
      !Array.isArray(migrations) ||
      typeof last !== "function" ||
      last.name !== "Channels1793923200000"
    )
      throw new Error("Unexpected migration history");
    database.setOptions({ migrations: migrations.slice(0, -1) });
  }
  await database.initialize();
  await database.runMigrations();
  return database;
}
