import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
export const headerLimit = 8 << 20,
  objectLimit = 20000,
  byteLimit = 64 * 2 ** 30;
const streams = new Set([
  "logs/everything",
  "traces/everything",
  "metadata/trace_time_index_everything",
]);
const date =
  /^\d{4}\/(?:0[1-9]|1[012])\/(?:0[1-9]|[12]\d|3[01])\/(?:[01]\d|2[0-3])$/;
const file = /^[a-zA-Z0-9_-]{1,100}\.parquet$/;
type Row = Record<string, any>;
const fields = {
  schema: ["key2", "start_dt", "value"],
  history: ["stream_type", "stream_name", "start_dt", "value"],
  files: [
    "id",
    "account",
    "org",
    "stream",
    "date",
    "file",
    "deleted",
    "flattened",
    "min_ts",
    "max_ts",
    "records",
    "original_size",
    "compressed_size",
    "index_size",
    "mindex_size",
    "bloom_ver",
    "updated_at",
  ],
  stats: [
    "id",
    "org",
    "stream",
    "file_num",
    "min_ts",
    "max_ts",
    "records",
    "original_size",
    "compressed_size",
    "index_size",
    "mindex_size",
    "is_recent",
  ],
} as const;
export interface ObjectFile {
  path: string;
  size: number;
  sha256: string;
}
export interface TelemetryHeader {
  format: 1;
  schema: Row[];
  history: Row[];
  files: Row[];
  stats: Row[];
  objects: ObjectFile[];
}
function requireValue(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unsupported retained telemetry layout.");
}
function safeStream(v: string) {
  return (
    typeof v === "string" && v.startsWith("default/") && streams.has(v.slice(8))
  );
}
function exact(r: Row, keys: readonly string[]) {
  requireValue(
    r &&
      typeof r === "object" &&
      !Array.isArray(r) &&
      Object.keys(r).length === keys.length &&
      keys.every((k) => Object.hasOwn(r, k)),
  );
}
function ordinarySchema(raw: string) {
  requireValue(typeof raw === "string" && raw.length <= 1048576);
  const decoded = JSON.parse(raw),
    schemas = Array.isArray(decoded) ? decoded : [decoded];
  requireValue(schemas.length > 0 && schemas.length <= 64);
  for (const s of schemas) {
    requireValue(
      s &&
        Object.keys(s).every((k) => ["fields", "metadata"].includes(k)) &&
        Array.isArray(s.fields) &&
        s.fields.length <= 2048,
    );
    for (const f of s.fields)
      requireValue(
        f &&
          typeof f.name === "string" &&
          /^[\w.:-]{1,255}$/.test(f.name) &&
          [
            "Null",
            "Boolean",
            "Float64",
            "Int64",
            "UInt64",
            "Utf8",
            "LargeUtf8",
            "Float32",
            "Int32",
            "UInt32",
          ].includes(f.data_type) &&
          typeof f.nullable === "boolean" &&
          Object.keys(f.metadata ?? {}).length === 0 &&
          Object.keys(f).every((k) =>
            [
              "name",
              "nullable",
              "data_type",
              "dict_id",
              "dict_is_ordered",
              "metadata",
            ].includes(k),
          ),
      );
    for (const [k, v] of Object.entries(s.metadata ?? {})) {
      if (["start_dt", "end_dt", "created_at"].includes(k)) {
        requireValue(typeof v === "string" && /^\d{1,16}$/.test(v));
        continue;
      }
      requireValue(k === "settings" && typeof v === "string");
      const settings = JSON.parse(v);
      for (const [key, value] of Object.entries(settings)) {
        if (
          [
            "index_fields",
            "bloom_filter_fields",
            "full_text_search_keys",
          ].includes(key)
        )
          requireValue(
            Array.isArray(value) &&
              value.length <= 256 &&
              value.every(
                (f) => typeof f === "string" && /^[\w.:-]{1,255}$/.test(f),
              ),
          );
        else if (
          [
            "partition_keys",
            "distinct_value_fields",
            "extended_retention_days",
          ].includes(key)
        )
          requireValue(
            value && typeof value === "object" && !Object.keys(value).length,
          );
        else if (
          ["data_retention", "max_query_range", "index_updated_at"].includes(
            key,
          )
        )
          requireValue(Number.isSafeInteger(value) && Number(value) >= 0);
        else if (key === "storage_type") requireValue(value === "normal");
        else
          requireValue(
            [
              "store_original_data",
              "approx_partition",
              "index_original_data",
              "index_all_values",
              "enable_distinct_fields",
              "enable_log_patterns_extraction",
              "is_llm_stream",
            ].includes(key) && typeof value === "boolean",
          );
      }
    }
  }
}
/** Derive every local native object path from validated catalog row fields. */
export function pathsFor(r: Row): [string, number][] {
  const [org, type, name] = r.stream.split("/");
  const base = org + "/" + type + "/" + name + "/" + r.date + "/" + r.file;
  const objects: [string, number][] = [[base, r.compressed_size]];
  if (r.index_size)
    objects.push([
      org +
        "/index/" +
        name +
        "_" +
        type +
        "/" +
        r.date +
        "/" +
        r.file.replace(/\.parquet$/, ".ttv"),
      r.index_size,
    ]);
  return objects;
}
export function checkHeader(doc: TelemetryHeader, checkObjects = true) {
  requireValue(
    doc &&
      doc.format === 1 &&
      Buffer.byteLength(JSON.stringify(doc)) <= headerLimit,
  );
  for (const [kind, cols] of Object.entries(fields)) {
    const rows = doc[kind as keyof typeof fields];
    requireValue(Array.isArray(rows) && rows.length <= objectLimit);
    for (const r of rows) {
      exact(r, cols);
      if (kind === "schema" || kind === "history") {
        requireValue(
          streams.has(
            kind === "schema" ? r.key2 : r.stream_type + "/" + r.stream_name,
          ) &&
            Number.isSafeInteger(r.start_dt) &&
            r.start_dt >= 0,
        );
        ordinarySchema(r.value);
      } else {
        requireValue(safeStream(r.stream) && r.org === "default");
        for (const [key, v] of Object.entries(r))
          if (!["account", "org", "stream", "date", "file"].includes(key))
            requireValue(
              typeof v === "number" && Number.isSafeInteger(v) && v >= 0,
            );
        if (kind === "files")
          requireValue(
            r.account === "" &&
              r.deleted === 0 &&
              r.flattened === 0 &&
              r.mindex_size === 0 &&
              date.test(r.date) &&
              file.test(r.file) &&
              r.compressed_size >= 8,
          );
      }
    }
  }
  const known = new Set(doc.schema.map((s) => "default/" + s.key2));
  const wanted = new Map<string, number>();
  for (const r of doc.files) {
    requireValue(known.has(r.stream));
    for (const [p, n] of pathsFor(r)) {
      requireValue(!wanted.has(p));
      wanted.set(p, n);
    }
  }
  if (checkObjects) {
    requireValue(
      Array.isArray(doc.objects) &&
        doc.objects.length === wanted.size &&
        wanted.size <= objectLimit,
    );
    let total = 0;
    for (const o of doc.objects) {
      exact(o, ["path", "size", "sha256"]);
      requireValue(
        wanted.get(o.path) === o.size && /^[0-9a-f]{64}$/.test(o.sha256),
      );
      wanted.delete(o.path);
      total += o.size;
    }
    requireValue(total <= byteLimit);
  }
}
/** Only the release's event index and stream schemas are selected. Administration tables and
 * installation authentication stay inside the target's own native SQLite database. */
export class ObserveCatalog {
  readonly db: DatabaseSync;
  constructor(root: string) {
    this.db = new DatabaseSync(join(root, "db", "metadata.sqlite"), {
      allowExtension: false,
    });
    this.db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3500");
    try {
      const row = this.db
        .prepare(
          "SELECT version FROM seaql_migrations ORDER BY version DESC LIMIT 1",
        )
        .get();
      requireValue(row?.version === "m20261004_000001_create_query_history");
    } catch (e) {
      this.db.close();
      throw e;
    }
  }
  read(): TelemetryHeader {
    const rows = (sql: string) =>
      this.db.prepare(sql + " LIMIT " + (objectLimit + 1)).all() as Row[];
    const any = (sql: string) => this.db.prepare(sql + " LIMIT 1").get();
    requireValue(
      !any("SELECT 1 FROM meta WHERE module='schema' AND key1<>'default'"),
    );
    requireValue(!any("SELECT 1 FROM schema_history WHERE org<>'default'"));
    requireValue(!any("SELECT 1 FROM file_list WHERE org<>'default'"));
    for (const t of [
      "file_list_deleted",
      "file_list_jobs",
      "file_list_history",
      "file_list_dump_stats",
      "pipeline",
      "alerts",
      "enrichment_tables",
      "backfill_jobs",
      "org_storage_providers",
    ])
      requireValue(!any("SELECT 1 FROM " + t));
    requireValue(!any("SELECT 1 FROM file_list WHERE deleted<>0"));
    const doc: TelemetryHeader = {
      format: 1,
      schema: rows(
        "SELECT " +
          fields.schema.join(",") +
          " FROM meta WHERE module='schema' AND key1='default' ORDER BY key2,start_dt",
      ),
      history: rows(
        "SELECT " +
          fields.history.join(",") +
          " FROM schema_history ORDER BY stream_type,stream_name,start_dt",
      ),
      files: rows(
        "SELECT " +
          fields.files.join(",") +
          " FROM file_list WHERE deleted=0 ORDER BY id",
      ),
      stats: rows(
        "SELECT " + fields.stats.join(",") + " FROM stream_stats ORDER BY id",
      ),
      objects: [],
    };
    checkHeader(doc, false);
    return doc;
  }
  replace(doc: TelemetryHeader) {
    checkHeader(doc);
    this.read();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(
        "DELETE FROM meta WHERE module='schema' AND key1='default'; DELETE FROM schema_history; DELETE FROM file_list; DELETE FROM file_list_history; DELETE FROM file_list_deleted; DELETE FROM file_list_jobs; DELETE FROM file_list_dump_stats; DELETE FROM stream_stats",
      );
      for (const [k, t, extra] of [
        ["schema", "meta", { module: "schema", key1: "default" }],
        ["history", "schema_history", { org: "default" }],
        ["files", "file_list", {}],
        ["stats", "stream_stats", {}],
      ] as const) {
        const cols = [...Object.keys(extra), ...fields[k]];
        const statement = this.db.prepare(
          "INSERT INTO " +
            t +
            " (" +
            cols.join(",") +
            ") VALUES (" +
            cols.map(() => "?").join(",") +
            ")",
        );
        for (const r of doc[k])
          statement.run(...Object.values(extra), ...fields[k].map((c) => r[c]));
      }
      this.db.exec("COMMIT; PRAGMA wal_checkpoint(FULL)");
    } catch (e) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw e;
    }
  }
  close() {
    this.db.close();
  }
}
