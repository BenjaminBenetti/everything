import type { DataSource, QueryRunner } from "typeorm";

/** The full PostgreSQL transaction ID lets a coordinator distinguish a lost commit reply from a
 * lost prepared transaction. The release journal retains this vote before deciding to commit. */
export async function transactionVote(runner: QueryRunner): Promise<string> {
  const [row] = await runner.query("SELECT pg_current_xact_id()::text AS xid");
  return row.xid;
}

/** Resolve the local database owner's exact prepared transaction. After a lost reply, require
 * PostgreSQL to confirm the recorded full transaction ID committed before acknowledging success. */
export async function resolvePrepared(
  db: DataSource,
  gid: string,
  commit: boolean,
  vote?: string,
) {
  if (
    !/^evb_(everything|artifact|app_data)_[0-9a-f]{32}$/.test(gid) ||
    (commit && (typeof vote !== "string" || !/^[0-9]{1,20}$/.test(vote)))
  )
    throw new Error("Invalid activation decision.");
  const [prepared] = await db.query(
    "SELECT transaction::text AS xid FROM pg_prepared_xacts WHERE gid=$1 AND database=current_database() AND owner=current_user",
    [gid],
  );
  if (prepared) {
    if (commit && BigInt(prepared.xid) !== BigInt.asUintN(32, BigInt(vote!)))
      throw new Error("Prepared transaction changed.");
    await db.query(`${commit ? "COMMIT" : "ROLLBACK"} PREPARED '${gid}'`);
  } else if (commit) {
    const [row] = await db.query("SELECT pg_xact_status($1::xid8) AS status", [
      vote,
    ]);
    if (row.status !== "committed")
      throw new Error("PostgreSQL could not confirm the commit.");
  }
}
