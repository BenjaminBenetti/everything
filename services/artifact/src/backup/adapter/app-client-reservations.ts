import { createServer, type Server } from "node:http";
import { lstat, mkdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import type { DataSource } from "typeorm";
import { appApiClientMigrationName } from "../../capability/schema/app-api-client-layout.js";

/** One app's reservation of a scoped client, as this installation records it. Never archived. */
export interface AppClientReservation {
  /** Keycloak's internal ID reserved for the client; null only for a deletion record without one. */
  readonly keycloakId: string | null;
  readonly appId: string;
  readonly ownerId: string;
  readonly state: "pending" | "active" | "revoked" | "deleting";
}

/** Every reservation, and whether the installation has adopted scoped app clients at all. */
export interface ReservationInventory {
  readonly adopted: boolean;
  readonly reservations: readonly AppClientReservation[];
}

/** More reservations than an installation's realm can hold clients refuses the inventory. */
export const maxReservations = 4096;

/**
 * Read every app client reservation in one read-only transaction that waits at most five seconds
 * for a lock: no input selects anything, and nothing is written.
 */
export async function readReservations(
  db: Pick<DataSource, "createQueryRunner">,
): Promise<ReservationInventory> {
  const runner = db.createQueryRunner();
  try {
    await runner.connect();
    await runner.startTransaction("REPEATABLE READ");
    await runner.query("SET TRANSACTION READ ONLY");
    await runner.query("SET LOCAL lock_timeout = '5s'");
    const [layout] = (await runner.query(
      `SELECT to_regclass('public.app_api_client_bindings') IS NOT NULL AS present,
        EXISTS (SELECT 1 FROM public.artifact_migrations WHERE name = $1) AS recorded`,
      [appApiClientMigrationName],
    )) as { present: boolean; recorded: boolean }[];
    if (!layout || layout.present !== layout.recorded)
      throw new Error("The app API client table needs review.");
    if (!layout.present) return { adopted: false, reservations: [] };
    const rows = (await runner.query(
      `SELECT keycloak_id::text AS "keycloakId", artifact_id::text AS "appId",
        owner_id AS "ownerId", state
      FROM public.app_api_client_bindings ORDER BY artifact_id LIMIT $1`,
      [maxReservations + 1],
    )) as AppClientReservation[];
    if (rows.length > maxReservations)
      throw new Error("Too many app client reservations.");
    return { adopted: true, reservations: rows };
  } finally {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    await runner.release();
  }
}

/**
 * Serve the reservation inventory to Settings backup's realm owner alone, on a Unix socket in a
 * directory only the backup owners' containers mount: one fixed operation, `POST /reservations`
 * with no body. Every failure answers 409 with nothing else; nothing is logged.
 */
export async function serveAppClientReservations(
  db: Pick<DataSource, "createQueryRunner">,
  socket: string,
): Promise<Server> {
  if (!isAbsolute(socket) || !socket.endsWith(".sock"))
    throw new Error("Invalid reservation socket.");
  await mkdir(dirname(socket), { mode: 0o700, recursive: true });
  try {
    if (!(await lstat(socket)).isSocket())
      throw new Error("Unexpected socket path.");
    await unlink(socket);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const server = createServer(
    { requestTimeout: 15000, headersTimeout: 10000, maxHeaderSize: 2048 },
    async (req, res) => {
      if (req.method !== "POST" || req.url !== "/reservations") {
        res.writeHead(404).end();
        return;
      }
      try {
        for await (const part of req as AsyncIterable<Buffer>)
          if (part.length) throw new Error("Unexpected input.");
        const body = JSON.stringify(await readReservations(db));
        res
          .writeHead(200, {
            "content-type": "application/json",
            "cache-control": "no-store",
          })
          .end(body);
      } catch {
        res.writeHead(409).end();
      }
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  return server;
}
