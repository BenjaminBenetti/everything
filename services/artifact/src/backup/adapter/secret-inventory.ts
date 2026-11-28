import { records } from "@everything/persistence/backup-records";
import { join } from "node:path";
import type { DataSource } from "typeorm";
import {
  backupUuid,
  location,
  maxSecretCount,
  type SecretBinding,
} from "../model/secret-address.js";

const sourceTables = [
  "artifacts",
  "credential_records",
  "app_api_keys",
  "app_credential_bindings",
] as const;
type SourceTable = (typeof sourceTables)[number];
interface Row {
  id: string;
  owner_id: string;
  artifact_id: string;
  credential_id: string;
  kind: string;
  version: number;
  value_id: string | null;
  key_hash: string;
  revoked_at: string | null;
}
type Rows = (table: SourceTable) => AsyncIterable<Row>;

/** Classify only catalog-owned dynamic apps. Older served versions may be bound even after the
 * credential has advanced. Their exact recorded value identity is preserved independently. */
async function inventory(rows: Rows) {
  const apps = new Map<string, string>(),
    versions = new Map<string, Row>(),
    result = new Map<string, SecretBinding>();
  for (const table of sourceTables) {
    let count = 0;
    for await (const row of rows(table)) {
      if (++count > 100000)
        throw new Error("App credential catalog exceeds supported size.");
      if (table === "artifacts") {
        if (row.kind === "dynamic") {
          if (!backupUuid.test(row.id) || !row.owner_id)
            throw new Error("Invalid dynamic app owner.");
          apps.set(row.id, row.owner_id);
        }
        continue;
      }
      if (table === "credential_records") {
        versions.set(row.id, row);
        continue;
      }
      if (
        !apps.has(row.artifact_id) ||
        row.owner_id !== apps.get(row.artifact_id)
      )
        throw new Error("App credential owner mismatch.");
      let binding: SecretBinding;
      if (table === "app_api_keys") {
        if (!/^[a-f0-9]{64}$/.test(row.key_hash))
          throw new Error("Invalid webhook verifier.");
        binding = {
          address: { kind: "webhook", app: row.artifact_id },
          owner: row.owner_id,
          hash: row.key_hash,
        };
      } else {
        const latest = versions.get(row.credential_id);
        if (
          !latest ||
          latest.revoked_at !== null ||
          latest.version < row.version ||
          (latest.version === row.version &&
            row.value_id !== latest.value_id) ||
          (row.value_id !== null && !backupUuid.test(row.value_id))
        )
          throw new Error("Grant does not match its durable version.");
        binding = {
          address: {
            kind: "grant",
            app: row.artifact_id,
            credential: row.credential_id,
            version: row.version,
          },
          owner: row.owner_id,
          valueId: row.value_id,
        };
      }
      const name = location(binding.address).name,
        prior = result.get(name);
      if (prior && JSON.stringify(prior) !== JSON.stringify(binding))
        throw new Error("Conflicting app credential bindings.");
      result.set(name, binding);
      if (result.size > maxSecretCount)
        throw new Error("App credential count exceeds backup limits.");
    }
  }
  return new Map([...result].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function projectionSecrets(dir: string) {
  return inventory(async function* (table) {
    for await (const raw of records(join(dir, table + ".rows")))
      yield JSON.parse(raw);
  });
}

const columns: Record<SourceTable, string> = {
  artifacts: "id,owner_id,kind",
  credential_records: "id,version,value_id,revoked_at",
  app_api_keys: "artifact_id,owner_id,key_hash",
  app_credential_bindings:
    "artifact_id,owner_id,credential_id,version,value_id",
};

/** A destination's own catalog supplies its old bindings before its catalog transaction prepares. */
export function liveSecrets(db: DataSource) {
  return db.transaction("REPEATABLE READ", async (manager) =>
    inventory(async function* (table) {
      await manager.query(
        "DECLARE backup_bindings NO SCROLL CURSOR FOR SELECT " +
          columns[table] +
          " FROM public." +
          table +
          " ORDER BY id",
      );
      try {
        for (;;) {
          const batch: Row[] = await manager.query(
            "FETCH FORWARD 256 FROM backup_bindings",
          );
          if (!batch.length) return;
          yield* batch;
        }
      } finally {
        await manager.query("CLOSE backup_bindings");
      }
    }),
  );
}
