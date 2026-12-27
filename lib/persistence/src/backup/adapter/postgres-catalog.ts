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
  /** Tables a service creates only once it adopts a feature, not when it starts. */
  deferred?: DeferredLayout;
  /** Consecutive regular migrations that added whole tables, newest first. */
  tableAdditions?: readonly {
    migration: string;
    tables: readonly string[];
  }[];
  /** Consecutive regular migrations that added defaulted columns, newest first. */
  columnAdditions?: readonly {
    migration: string;
    table: string;
    columns: readonly string[];
  }[];
}

/**
 * One migration that the service does not run when it starts, and the tables it creates. A database
 * has exactly one of two layouts: without them, which is byte for byte the layout of releases that
 * never had them, or with them and their migration recorded. Anything else still needs review.
 * Archives say which layout they were captured in, and either restores into either layout.
 */
export interface DeferredLayout {
  /** The migration's name, as the migrations table records it. */
  migration: string;
  /** The tables it creates, in foreign-key insertion order, after the policy's tables. */
  tables: readonly CatalogTable[];
  /**
   * Create the tables, with their keys and checks, as transaction-local copies that refer to the
   * transaction-local copies of the policy's tables: a preview of an archive with them into a
   * database without them, which changes nothing.
   */
  preview(runner: QueryRunner): Promise<void>;
  /**
   * Run the migration and record it in this transaction, so an archive with the tables restores into
   * a database without them, and both commit or abort together. `isolated` is true for a disposable
   * operator database; otherwise this refuses while the installation may not adopt the tables yet.
   */
  activate(runner: QueryRunner, isolated: boolean): Promise<void>;
}

/** Which of a deferred layout's two forms a database or archive has. */
type Layout = "base" | "deferred";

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

/** The live database's layout, and the header an archive of either layout must carry. */
interface CatalogState {
  live: Layout;
  header(layout: Layout): Header;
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
    await this.transaction("source", async (runner, state) => {
      digest.update(JSON.stringify(state.header(state.live)));
      for (const table of this.layoutTables(state.live)) {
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
    await this.transaction("source", async (runner, state) => {
      const meta = await open(join(directory, "catalog"), "wx", 0o600);
      try {
        await writeRecord(meta, JSON.stringify(state.header(state.live)));
        for (const table of this.layoutTables(state.live)) {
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
    const archive = this.archiveLayout(files);
    if (!archive) throw new Error("Unrecognized catalog contents.");
    let vote: string | undefined;
    await this.transaction(
      "stage",
      async (runner, state) => {
        const meta = records(join(directory, "catalog"));
        try {
          const record = await meta.next();
          if (record.done) throw new Error("Incompatible database catalog.");
          const header = state.header(archive.layout);
          // Remove exactly the migrations corresponding to the missing groups of files.
          // Destinations still validate the full live layout and clear it on replacement.
          for (const addition of archive.omitted) {
            const last = header.migrations.findLastIndex(
              (name) => name !== this.policy.deferred?.migration,
            );
            if (header.migrations[last] !== addition.migration)
              throw new Error("Incompatible database catalog.");
            header.migrations.splice(last, 1);
            header.schema = header.schema.filter(
              (entry) => !addition.tables.includes(entry.table),
            );
          }
          const schema = this.archiveSchema(record.value, header);
          const names = [
            ...this.layoutTables(state.live).map((t) => t.name),
            ...this.policy.exclude,
          ];
          const preview = !!action && "validate" in action;
          // An archive with the deferred tables into a database without them: a preview adds
          // transaction-local copies; a restore adopts them in the transaction it commits with.
          const adopt = archive.layout === "deferred" && state.live === "base";
          if (preview) {
            await this.previewTables(runner, names);
            if (adopt) await this.policy.deferred!.preview(runner);
          } else if (action) {
            if (adopt) {
              await this.policy.deferred!.activate(runner, false);
              names.push(...this.policy.deferred!.tables.map((t) => t.name));
            }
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
            if (adopt) {
              await this.policy.deferred!.activate(runner, true);
              names.push(...this.policy.deferred!.tables.map((t) => t.name));
            }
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
          for (const [index, table] of archive.tables.entries()) {
            const columns = schema[index]!.columns;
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

  /** Match complete file sets before opening anything. No archive path becomes an identifier. */
  private archiveLayout(files: string[]) {
    const matches = (tables: readonly CatalogTable[]) =>
      sameNames(files, ["catalog", ...tables.map((t) => t.name + ".rows")]);
    for (const layout of ["base", "deferred"] as const) {
      if (layout === "deferred" && !this.policy.deferred) continue;
      let tables = this.layoutTables(layout);
      const additions = this.policy.tableAdditions ?? [];
      if (matches(tables)) return { layout, tables, omitted: [] };
      for (const [index, addition] of additions.entries()) {
        const previous = tables.filter(
          (t) => !addition.tables.includes(t.name),
        );
        if (previous.length + addition.tables.length !== tables.length) break;
        tables = previous;
        if (matches(tables))
          return { layout, tables, omitted: additions.slice(0, index + 1) };
      }
    }
    return undefined;
  }

  /**
   * Match the entire header against locally derived schemas. Older rows must omit exactly the
   * added columns, so INSERT uses the destination's defaults. Never take identifiers from a file.
   */
  private archiveSchema(record: string, current: Header): SchemaRecord[] {
    if (record === JSON.stringify(current)) return current.schema;
    const previous = structuredClone(current);
    // Walk back one regular migration at a time. The deferred layout is independent and stays put.
    for (const addition of this.policy.columnAdditions ?? []) {
      const last = previous.migrations.findLastIndex(
        (name) => name !== this.policy.deferred?.migration,
      );
      if (previous.migrations[last] !== addition.migration) break;
      const table = previous.schema.find(
        (entry) => entry.table === addition.table,
      );
      if (
        !table ||
        !addition.columns.every((name) => table.columns.includes(name))
      )
        break;
      table.columns = table.columns.filter(
        (name) => !addition.columns.includes(name),
      );
      previous.migrations.splice(last, 1);
      if (record === JSON.stringify(previous)) return previous.schema;
    }
    throw new Error("Incompatible database catalog.");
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

  /** The tables a layout stores, in foreign-key insertion order. */
  private layoutTables(layout: Layout): readonly CatalogTable[] {
    return layout === "deferred" && this.policy.deferred
      ? [...this.policy.tables, ...this.policy.deferred.tables]
      : this.policy.tables;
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
    work: (runner: QueryRunner, state: CatalogState) => Promise<void>,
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
      const deferred = this.policy.deferred;
      const found: { name: string; schema: string; kind: string }[] =
        await runner.query(
          "SELECT relname AS name, n.nspname AS schema, relkind AS kind FROM pg_class JOIN pg_namespace n ON n.oid=relnamespace WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND relkind IN ('r','p','f','m','v')",
        );
      // Exactly the policy's relations, or exactly those and the deferred tables: nothing else.
      const live = (["base", "deferred"] as const).find(
        (layout) =>
          (layout === "base" || deferred) &&
          sameNames(
            found.map((r) => r.name),
            [
              ...names,
              ...(layout === "deferred"
                ? deferred!.tables.map((t) => t.name)
                : []),
            ],
          ),
      );
      if (found.some((r) => r.schema !== "public" || r.kind !== "r") || !live)
        throw new Error("Database storage needs review.");
      const applied: { name: string }[] = await runner.query(
        `SELECT name FROM public.${identifier(this.policy.migrations)} ORDER BY id`,
      );
      const migrations = applied.map((r) => r.name);
      const regular = this.db.migrations.map(
        (m) => m.name ?? m.constructor.name,
      );
      const base = migrations.filter((name) => name !== deferred?.migration);
      if (
        !sameNames(migrations, [
          ...regular,
          ...(live === "deferred" ? [deferred!.migration] : []),
        ]) ||
        // Only a trusted, ordered history can supply earlier headers.
        ((this.policy.columnAdditions || this.policy.tableAdditions) &&
          base.some((name, i) => name !== regular[i]))
      )
        throw new Error("Unsupported database migrations.");
      for (const t of this.layoutTables(live)) {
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
      }
      const header = (layout: Layout): Header => {
        const schema: SchemaRecord[] = this.layoutTables(layout).map((t) => ({
          table: t.name,
          columns: this.columns(t),
        }));
        return {
          version: 1,
          schema,
          // The deferred migration is listed last whenever it ran, so archives compare alike.
          migrations:
            layout === "deferred" ? [...base, deferred!.migration] : [...base],
        } as Header;
      };
      await work(runner, { live, header });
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
