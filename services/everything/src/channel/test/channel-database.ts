import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import pg from "pg";
import { createApplicationDatabase } from "../../persistence/factory/application-database.js";

/** An opt-in loopback PostgreSQL server. Tests own only their randomly named databases. */
const server = process.env.CHANNELS_TEST_DATABASE_URL;
export const skipDatabase = !server;

/** Create a migrated disposable database, optionally before the channel and voice migrations. */
export async function channelDatabase(
  context: TestContext,
  role: "source" | "stage" | "release" = "source",
  previous = false,
) {
  const address = new URL(server!);
  if (!["127.0.0.1", "localhost"].includes(address.hostname))
    throw new Error("Use an isolated loopback test server.");
  if (role === "release" && process.env.CHANNELS_TEST_PREPARED !== "1")
    throw new Error("Prepared transactions require an isolated test server.");
  const admin = new pg.Client({ connectionString: server });
  await admin.connect();
  // Release-mode validation requires this exact database name. Never adopt or replace an existing one.
  const name =
    role === "release"
      ? "everything"
      : "backup_" + role + "_" + randomUUID().replaceAll("-", "");
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } catch (error) {
    await admin.end();
    throw error;
  }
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
    const names = Array.isArray(migrations)
      ? migrations
          .slice(-3)
          .map((item) => (typeof item === "function" ? item.name : undefined))
      : [];
    if (
      !Array.isArray(migrations) ||
      names[0] !== "Channels1793923200000" ||
      names[1] !== "AgentReadback1794009600000" ||
      names[2] !== "ReadbackRewrite1794096000000"
    )
      throw new Error("Unexpected migration history");
    database.setOptions({ migrations: migrations.slice(0, -3) });
  }
  await database.initialize();
  await database.runMigrations();
  return database;
}
