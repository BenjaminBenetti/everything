import AsyncLock from "async-lock";
import type { DataSource, QueryRunner } from "typeorm";
import { AppApiNotReadyError } from "../error/app-api-client-errors.js";

/**
 * The session-level advisory lock that every change to scoped app clients holds shared, from reading
 * an app's binding until its Keycloak client and binding agree again, and that a revert holds
 * exclusively until its operator ends it. Session-level, so a process that dies releases it.
 */
const fenceKey = "hashtext('everything.app_api_client_provisioning')";

/**
 * Take the fence shared until the current transaction ends, unless a revert holds it; true when taken.
 * A restore that adopts the table does, so it never adopts while a revert keeps the table away.
 */
export const scopedClientFenceTransactionSql = `SELECT pg_try_advisory_xact_lock_shared(${fenceKey}) AS taken`;

/** A connection holding the fence, and how to give it back. */
export interface HeldFence {
  /** Release the fence and the connection; a connection that can't release it is discarded. */
  release(): Promise<void>;
}

/**
 * Keeps a revert and changes to scoped app clients apart. Each change runs while holding the fence
 * shared, on a connection of its own, so the reserve, the Keycloak client's creation, and the pin it
 * needs can't overlap a revert. A change never waits for a revert: while one holds the fence, it
 * refuses, changing nothing. Changes run one at a time, so a held connection never starves the
 * changes' own queries of connections.
 */
export class ScopedClientFence {
  // ===========================================
  // State
  // ===========================================

  private readonly queue = new AsyncLock();

  // ===========================================
  // Construction
  // ===========================================

  /** Bind the service's database. */
  constructor(
    private readonly database: Pick<DataSource, "createQueryRunner">,
  ) {}

  // ===========================================
  // Operations
  // ===========================================

  /** Run a change to scoped clients, unless a revert holds them. */
  run<T>(change: () => Promise<T>): Promise<T> {
    return this.queue.acquire("fence", async () => {
      const held = await hold(this.database, "shared");
      if (!held) throw new AppApiNotReadyError("revert");
      try {
        return await change();
      } finally {
        await held.release();
      }
    });
  }

  /**
   * Take the fence exclusively for a revert, on a connection of its own; undefined while a change or
   * another revert holds it. Nothing waits: the caller reports the installation busy.
   */
  static async exclusive(
    database: Pick<DataSource, "createQueryRunner">,
  ): Promise<HeldFence | undefined> {
    return hold(database, "exclusive");
  }
}

/** Try to take the fence on a new connection, which is returned to the pool only once released. */
async function hold(
  database: Pick<DataSource, "createQueryRunner">,
  mode: "shared" | "exclusive",
): Promise<HeldFence | undefined> {
  const suffix = mode === "shared" ? "_shared" : "";
  const runner = database.createQueryRunner();
  try {
    await runner.connect();
    const [row] = (await runner.query(
      `SELECT pg_try_advisory_lock${suffix}(${fenceKey}) AS held`,
    )) as { held: boolean }[];
    if (!row?.held) {
      await runner.release();
      return undefined;
    }
  } catch (error) {
    await discard(runner, error);
    throw error;
  }
  return {
    release: async () => {
      try {
        const [row] = (await runner.query(
          `SELECT pg_advisory_unlock${suffix}(${fenceKey}) AS released`,
        )) as { released: boolean }[];
        if (!row?.released) throw new Error("The fence was not held");
      } catch (error) {
        // Ending the session is the only other way to release a session-level lock.
        await discard(runner, error);
        return;
      }
      await runner.release();
    },
  };
}

/** Close the connection instead of returning it to the pool, which ends its session's locks. */
async function discard(runner: QueryRunner, error: unknown): Promise<void> {
  const postgres = runner as QueryRunner & {
    releasePostgresConnection?: (error: unknown) => Promise<void>;
  };
  if (postgres.releasePostgresConnection)
    await postgres.releasePostgresConnection(error);
  else await runner.release();
}
