import {
  resolvePrepared,
  transactionVote,
} from "../service/prepared-transaction.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { DataSource, QueryRunner } from "typeorm";
import {
  maxRecordBytes,
  records,
  writeRecord,
} from "../service/record-file.js";

/** Policy supplied by the owning service in foreign-key insertion order. The destination database
 * already has that service's trusted migrations. The archive carries only record values. */
export interface CatalogTable {
  name: string;
  /** Replace a transient build-source capability with an unreachable hash. */
  regenerateHash?: string;
  /** A service may discard an unfinished operation from the saved-state projection. */
  savedRecord?: (document: string) => boolean;
  /** Rewrap selected secret-bearing records. All other raw JSON passes through losslessly. */
  transform?: (document: string) => Promise<string>;
  /** An identity column whose high-water mark must survive deletions. */
  sequence?: string;
}
export interface CatalogPolicy {
  tables: readonly CatalogTable[];
  exclude: readonly string[];
  migrations: string;
  /** A destination-owned table may retain a narrowly scoped local capability during replacement. */
  localReset?: {
    table: string;
    clearOthers(runner: QueryRunner): Promise<void>;
  };
}

/** Identifiers used in SQL come from local EntitySchemas, the local policy, or the validated
 * local PostgreSQL catalog. No identifier, type, SQL, hook or expression comes from the file. */
function identifier(name: string): string {
  if (!/^[a-z_][a-z_0-9]{0,62}$/.test(name))
    throw new Error("Unsupported PostgreSQL identifier.");
  return '"' + name + '"';
}
function sameNames(found: string[], expected: string[]): boolean {
  return (
    JSON.stringify([...found].sort()) === JSON.stringify([...expected].sort())
  );
}

interface SchemaRecord {
  table: string;
  columns: string[];
}
interface Header {
  version: number;
  migrations: string[];
  schema: SchemaRecord[];
}
interface SequenceState {
  last: string;
  called: boolean;
}

/** The maintenance adapter passes only isolated snapshot/shadow databases. It must publish a
 * reviewed candidate with the other stores in one local activation after these operations finish. */
export class PostgresCatalog {
  constructor(
    private readonly db: DataSource,
    private readonly policy: CatalogPolicy,
    private readonly releaseDatabase?: "everything" | "artifact",
  ) {}

  /** Fingerprint durable values under one snapshot, including sequence gaps. The opaque digest
   * never contains the portable key or changes when a browser session refreshes. */
  async inspect() {
    const digest = createHash("sha256");
    const totals = { files: 0, directories: 1, bytes: 0 };
    await this.transaction("source", async (runner, header) => {
      digest.update(JSON.stringify(header));
      for (const table of this.policy.tables) {
        await runner.query(`DECLARE backup_inspect NO SCROLL CURSOR FOR SELECT
          sha256(convert_to(row_to_json(t)::text,'UTF8')) AS digest,
          octet_length(row_to_json(t)::text) AS size FROM public.${identifier(table.name)} t ORDER BY id`);
        for (;;) {
          const rows: { digest: Buffer; size: number }[] = await runner.query(
            "FETCH FORWARD 128 FROM backup_inspect",
          );
          if (!rows.length) break;
          for (const row of rows) {
            digest.update(row.digest);
            totals.bytes += row.size;
            totals.files++;
          }
        }
        await runner.query("CLOSE backup_inspect");
        if (table.sequence) {
          const sequence = await this.sequence(runner, table);
          digest.update(
            JSON.stringify(
              await runner.query(
                `SELECT last_value::text,is_called FROM public.${identifier(sequence)}`,
              ),
            ),
          );
        }
      }
    });
    return { revision: digest.digest("hex"), totals };
  }

  /** Resolve only a transaction prepared by this owner in this installation database. */
  resolve(id: string, commit: boolean, vote?: string) {
    return resolvePrepared(this.db, this.gid(id), commit, vote);
  }

  private gid(id: string) {
    if (!this.releaseDatabase || !/^[0-9a-f]{32}$/.test(id))
      throw new Error("Invalid local transaction.");
    return "evb_" + this.releaseDatabase + "_" + id;
  }

  /** Capture exactly the known table layout under one read-only repeatable-read transaction. */
  async capture(directory: string): Promise<void> {
    await mkdir(directory, { mode: 0o700 });
    await this.transaction("source", async (runner, header) => {
      const meta = await open(join(directory, "catalog"), "wx", 0o600);
      try {
        await writeRecord(meta, JSON.stringify(header));
        for (const table of this.policy.tables) {
          const columns = this.columns(table);
          const all = columns.map(identifier).join(", ");
          const relation = "public." + identifier(table.name);
          await runner.query(`DECLARE backup_rows NO SCROLL CURSOR FOR
            SELECT CASE WHEN octet_length(doc) <= ${maxRecordBytes} THEN doc END AS doc
            FROM (SELECT row_to_json(r)::text AS doc FROM (SELECT ${all} FROM ${relation} ORDER BY id) r) d`);
          const file = await open(
            join(directory, table.name + ".rows"),
            "wx",
            0o600,
          );
          try {
            for (;;) {
              const batch: { doc: string | null }[] = await runner.query(
                "FETCH FORWARD 1 FROM backup_rows",
              );
              if (!batch.length) break;
              const doc = batch[0]?.doc;
              if (!doc)
                throw new Error("Database record exceeds the supported size.");
              if (table.savedRecord && !table.savedRecord(doc)) continue;
              await writeRecord(
                file,
                table.transform ? await table.transform(doc) : doc,
              );
            }
            await file.sync();
          } finally {
            await file.close();
          }
          await runner.query("CLOSE backup_rows");
          if (table.sequence) {
            const seq = await this.sequence(runner, table);
            const rows: SequenceState[] = await runner.query(
              `SELECT last_value::text AS last, is_called AS called FROM public.${identifier(seq)}`,
            );
            await writeRecord(meta, JSON.stringify(rows[0]));
          }
        }
        await meta.sync();
      } finally {
        await meta.close();
      }
    });
  }

  /** Load only a new, empty, migrated shadow database. Neither table names nor SQL programs are
   * read from the file. A failed import cannot change the live installation. */
  async stage(
    directory: string,
    action?: { validate: true } | { id: string },
  ): Promise<string | undefined> {
    if (!!action !== !!this.releaseDatabase)
      throw new Error("Unexpected catalog staging mode.");
    const files = await readdir(directory);
    if (
      !sameNames(files, [
        "catalog",
        ...this.policy.tables.map((t) => t.name + ".rows"),
      ])
    )
      throw new Error("Unrecognized catalog contents.");
    let vote: string | undefined;
    await this.transaction(
      "stage",
      async (runner, header) => {
        const meta = records(join(directory, "catalog"));
        try {
          const record = await meta.next();
          if (record.done || record.value !== JSON.stringify(header))
            throw new Error("Incompatible database catalog.");
          const names = [
            ...this.policy.tables.map((t) => t.name),
            ...this.policy.exclude,
          ];
          const preview = !!action && "validate" in action;
          if (preview) {
            await this.previewTables(runner, names);
          } else if (action) {
            // Hold all owning relations until the local coordinator commits or aborts.
            await runner.query(
              "TRUNCATE " +
                names
                  .filter((n) => n !== this.policy.localReset?.table)
                  .map((n) => "public." + identifier(n))
                  .join(","),
            );
            if (this.policy.localReset) {
              if (!this.policy.exclude.includes(this.policy.localReset.table))
                throw new Error("Invalid local reset table.");
              await this.policy.localReset.clearOthers(runner);
            }
          } else {
            for (const name of names) {
              if (
                (
                  await runner.query(
                    `SELECT 1 FROM public.${identifier(name)} LIMIT 1`,
                  )
                ).length
              )
                throw new Error("Expected an empty shadow database.");
            }
          }
          for (const table of this.policy.tables) {
            const columns = this.columns(table);
            const names = columns.map(identifier);
            const selected = names.map((n) => "r." + n);
            const args: string[] = [];
            if (table.regenerateHash) {
              names.push(identifier(table.regenerateHash));
              selected.push("$2::text");
            }
            const relation =
              (preview ? "pg_temp." : "public.") + identifier(table.name);
            const sql = `INSERT INTO ${relation} (${names.join(",")}) OVERRIDING SYSTEM VALUE
            SELECT ${selected.join(",")} FROM json_populate_record(NULL::${relation}, $1::json) AS r`;
            for await (const raw of records(
              join(directory, table.name + ".rows"),
            )) {
              const document = table.transform
                ? await table.transform(raw)
                : raw;
              const obj: unknown = JSON.parse(document);
              if (
                !obj ||
                typeof obj !== "object" ||
                !sameNames(Object.keys(obj), columns)
              )
                throw new Error("Database row does not match its schema.");
              if (table.savedRecord && !table.savedRecord(document)) continue;
              args[0] = document;
              if (table.regenerateHash)
                args[1] = randomBytes(32).toString("hex");
              await runner.query(sql, args);
            }
            if (table.sequence) {
              const row = await meta.next();
              if (row.done) throw new Error("Missing sequence state.");
              const state: SequenceState = JSON.parse(row.value);
              if (
                typeof state.last !== "string" ||
                !/^[1-9][0-9]{0,18}$/.test(state.last) ||
                typeof state.called !== "boolean"
              )
                throw new Error("Invalid sequence state.");
              const [maximum] = await runner.query(
                `SELECT max(${identifier(table.sequence)})::text AS id FROM ${relation}`,
              );
              if (
                maximum.id &&
                BigInt(maximum.id) >=
                  BigInt(state.last) + (state.called ? 1n : 0n)
              )
                throw new Error("Invalid database sequence high-water mark.");
              if (
                BigInt(state.last) + (state.called ? 1n : 0n) >
                9223372036854775807n
              )
                throw new Error(
                  "The next sequence value exceeds its supported range.",
                );
              if (preview) continue;
              const seq = await this.sequence(runner, table);
              if (action) {
                // Unlike setval, RESTART rolls back with the catalog, including on a late constraint failure.
                const next = BigInt(state.last) + (state.called ? 1n : 0n);
                await runner.query(
                  `ALTER SEQUENCE public.${identifier(seq)} RESTART WITH ${next}`,
                );
              } else
                await runner.query(
                  "SELECT setval($1::regclass, $2::bigint, $3::boolean)",
                  ["public." + seq, state.last, state.called],
                );
            }
          }
          if (!(await meta.next()).done)
            throw new Error("Unexpected catalog metadata.");
        } finally {
          await meta.return(undefined);
        }
        if (action && "id" in action) vote = await transactionVote(runner);
      },
      action,
    );
    return vote;
  }

  /** Preview uses transaction-local copies of the migrated tables. LIKE includes identity,
   * uniqueness and checks. PostgreSQL records foreign keys separately. Only locally mapped
   * names enter these declarations. The live session and message tables stay readable. */
  private async previewTables(runner: QueryRunner, names: string[]) {
    for (const name of names) {
      const table = identifier(name);
      await runner.query(
        `CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL) ON COMMIT DROP`,
      );
    }
    const refs: {
      src: string;
      dst: string;
      local: string[];
      remote: string[];
      match: string;
    }[] =
      await runner.query(`SELECT src.relname AS src, dst.relname AS dst, k.confmatchtype AS match,
      ARRAY(SELECT a.attname FROM unnest(k.conkey) WITH ORDINALITY c(num,pos)
        JOIN pg_attribute a ON a.attrelid=src.oid AND a.attnum=c.num ORDER BY c.pos)::text[] AS local,
      ARRAY(SELECT a.attname FROM unnest(k.confkey) WITH ORDINALITY c(num,pos)
        JOIN pg_attribute a ON a.attrelid=dst.oid AND a.attnum=c.num ORDER BY c.pos)::text[] AS remote
      FROM pg_constraint k JOIN pg_class src ON src.oid=k.conrelid JOIN pg_class dst ON dst.oid=k.confrelid
      WHERE k.contype='f' AND src.relnamespace='public'::regnamespace AND dst.relnamespace='public'::regnamespace`);
    for (const f of refs) {
      if (!names.includes(f.src) || !names.includes(f.dst) || f.match !== "s")
        throw new Error("Unsupported catalog relationship.");
      await runner.query(`ALTER TABLE pg_temp.${identifier(f.src)} ADD FOREIGN KEY (${f.local.map(identifier).join(",")})
        REFERENCES pg_temp.${identifier(f.dst)} (${f.remote.map(identifier).join(",")})`);
    }
  }

  private columns(table: CatalogTable): string[] {
    const columns = this.db
      .getMetadata(table.name)
      .columns.map((c) => c.databaseName)
      .sort();
    if (table.regenerateHash && !columns.includes(table.regenerateHash))
      throw new Error("Unknown derived field.");
    return columns.filter((c) => c !== table.regenerateHash);
  }

  private async sequence(
    runner: QueryRunner,
    table: CatalogTable,
  ): Promise<string> {
    const result = await runner.query(
      "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid WHERE n.nspname='public' AND c.relkind='S' AND c.oid=pg_get_serial_sequence($1,$2)::regclass",
      ["public." + table.name, table.sequence],
    );
    if (typeof result[0]?.relname !== "string")
      throw new Error("Missing local identity sequence.");
    return result[0].relname;
  }

  private async transaction(
    role: "source" | "stage",
    work: (runner: QueryRunner, header: Header) => Promise<void>,
    action?: { validate: true } | { id: string },
  ): Promise<void> {
    const runner = this.db.createQueryRunner();
    try {
      await runner.connect();
      await runner.startTransaction("REPEATABLE READ");
      if (role === "source") await runner.query("SET TRANSACTION READ ONLY");
      const [identity] = await runner.query(
        "SELECT current_database() AS name",
      );
      if (
        this.releaseDatabase
          ? identity.name !== this.releaseDatabase
          : !new RegExp("^backup_" + role + "_[0-9a-f]{32}$").test(
              identity.name,
            )
      )
        throw new Error("Expected an isolated operator-owned database.");
      await runner.query("SET LOCAL lock_timeout = '5s'");
      await runner.query("SET LOCAL TimeZone = 'UTC'");
      await runner.query("SET LOCAL search_path = pg_catalog, public");
      const names = [
        ...this.policy.tables.map((t) => t.name),
        ...this.policy.exclude,
        this.policy.migrations,
      ];
      const found: { name: string; schema: string; kind: string }[] =
        await runner.query(
          "SELECT relname AS name, n.nspname AS schema, relkind AS kind FROM pg_class JOIN pg_namespace n ON n.oid=relnamespace WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND relkind IN ('r','p','f','m','v')",
        );
      if (
        found.some((r) => r.schema !== "public" || r.kind !== "r") ||
        !sameNames(
          found.map((r) => r.name),
          names,
        )
      )
        throw new Error("Database storage needs review.");
      const applied: { name: string }[] = await runner.query(
        `SELECT name FROM public.${identifier(this.policy.migrations)} ORDER BY id`,
      );
      const migrations = applied.map((r) => r.name);
      if (
        !sameNames(
          migrations,
          this.db.migrations.map((m) => m.name ?? m.constructor.name),
        )
      )
        throw new Error("Unsupported database migrations.");
      const schema: SchemaRecord[] = [];
      for (const t of this.policy.tables) {
        const expected = this.db
          .getMetadata(t.name)
          .columns.map((c) => c.databaseName);
        const physical: { column_name: string }[] = await runner.query(
          "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1",
          [t.name],
        );
        if (
          !sameNames(
            physical.map((c) => c.column_name),
            expected,
          )
        )
          throw new Error("Database columns need review.");
        schema.push({ table: t.name, columns: this.columns(t) });
      }
      await work(runner, { version: 1, schema, migrations });
      if (action && "validate" in action) await runner.rollbackTransaction();
      else if (action && "id" in action) {
        await runner.query("SET CONSTRAINTS ALL IMMEDIATE");
        await runner.query(`PREPARE TRANSACTION '${this.gid(action.id)}'`);
      } else await runner.commitTransaction();
    } catch (error) {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      throw error;
    } finally {
      await runner.release();
    }
  }
}
