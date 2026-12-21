import { setTimeout as delay } from "node:timers/promises";
import type { DataSource } from "typeorm";
import type { SavedStateRuntime } from "./saved-state-runtime.js";
import {
  WorkspaceWriterGate,
  type WorkspaceClaimWriters,
} from "./workspace-writers.js";

export const ordinaryDatabaseClient = "everything-saved-state-runtime";

/** An already dispatched query can outlive its client's socket. Retire only this release
 * role's ordinary pool before inspecting committed data or installing a replacement. */
async function drainOrdinaryConnections(database: DataSource) {
  const predicate =
    "datname = current_database() AND usename = current_user AND application_name = $1 AND pid <> pg_backend_pid()";
  const deadline = Date.now() + 5000;
  while (true) {
    const sessions = await database.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE " +
        predicate,
      [ordinaryDatabaseClient],
    );
    if (!sessions.length) return;
    if (Date.now() >= deadline)
      throw new Error(
        "The previous application database connection is still active.",
      );
    await delay(30);
  }
}

/** Read the durable maintenance decision before admitting the first ordinary writer,
 * including on container restart while the coordinator is resolving a replacement. */
export async function openSavedStateWriters(
  runtime: SavedStateRuntime,
  database: DataSource,
  workloads: WorkspaceClaimWriters,
  journal: string,
  beforeResume: () => Promise<void> = async () => {},
) {
  const gate = new WorkspaceWriterGate(
    workloads,
    {
      async park() {
        await runtime.park();
        await drainOrdinaryConnections(database);
      },
      unpark: () => runtime.start(),
      beforeResume,
    },
    journal,
  );
  await gate.load();
  if (!gate.held) {
    await beforeResume();
    runtime.start();
  }
  return gate;
}
