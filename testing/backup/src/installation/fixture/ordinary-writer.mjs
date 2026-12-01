import { superviseWorkspaceWrites } from "../../../../../services/everything/build/backup/adapter/workspace-retirement.js";
superviseWorkspaceWrites();
// A long-running operation with an open workspace handle and a query already executing in
// PostgreSQL. Releasing the fixture's locks after restore would allow both stale writes.
import { createRequire } from "node:module";
import { open, access, writeFile } from "node:fs/promises";
import { join } from "node:path";
const pg = createRequire(
  new URL("../../../../../services/everything/package.json", import.meta.url),
)("pg");
process.on("SIGTERM", () => {}); // exercise the bounded forced-interruption path
process.on("message", async (message) => {
  if (typeof message !== "object") return;
  const { dir, note, applicationName } = message;
  const handle = await open(note, "r+");
  const db = new pg.Client({
    host: dir,
    port: 34876,
    user: "everything",
    database: "everything",
    application_name: applicationName,
  });
  await db.connect();
  await db.query("BEGIN");
  await db.query("UPDATE agents SET name='incomplete operation'");
  const pending = db.query(
    "SELECT pg_advisory_xact_lock(923716); UPDATE agents SET name='stale write'; COMMIT",
  );
  process.send("active");
  const timer = setInterval(async () => {
    try {
      await access(join(dir, "allow-stale"));
    } catch {
      return;
    }
    clearInterval(timer);
    await handle.write("stale", 0, "utf8");
    await writeFile(note, "late write into restored workspace");
  }, 10);
  await pending;
});
