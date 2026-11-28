import type { QueryRunner } from "typeorm";

/** A data-only representation. Expressions and SQL text from the file never enter a DDL command. */
export interface Sequence {
  name: string;
  kind: "serial" | "always" | "byDefault";
  start: string;
  step: string;
  min: string;
  max: string;
  cache: string;
  cycle: boolean;
  last: string;
  called: boolean;
}
export interface AppColumn {
  name: string;
  type: string;
  required: boolean;
  default?: { kind: "literal"; value: string } | { kind: "now" | "uuid" };
  sequence?: Sequence;
}
export interface AppIndex {
  name: string;
  columns: string[];
  unique: boolean;
  constraint: boolean;
  nullsEqual: boolean;
}
export function quoted(name: string) {
  if (typeof name !== "string" || !/^[a-z_][a-z0-9_]{0,62}$/.test(name))
    throw new Error("Unsupported app database identifier.");
  return '"' + name + '"';
}
const integral = new Set(["int2", "int4", "int8"]);
function integer(value: string) {
  if (typeof value !== "string" || !/^(-?[1-9][0-9]{0,18}|0)$/.test(value))
    throw new Error("Invalid app sequence value.");
  const n = BigInt(value);
  if (n < -(1n << 63n) || n >= 1n << 63n)
    throw new Error("Invalid app sequence range.");
  return n;
}
export function checkFeatures(c: AppColumn) {
  const s = c.sequence;
  if (s) {
    quoted(s.name);
    const min = integer(s.min),
      max = integer(s.max);
    if (
      !integral.has(c.type) ||
      !["serial", "always", "byDefault"].includes(s.kind) ||
      integer(s.start) < min ||
      integer(s.start) > max ||
      integer(s.last) < min ||
      integer(s.last) > max ||
      integer(s.step) === 0n ||
      integer(s.cache) < 1n ||
      max <= min ||
      typeof s.cycle !== "boolean" ||
      typeof s.called !== "boolean" ||
      c.default
    )
      throw new Error("Unsupported app sequence.");
  }
  const d = c.default;
  if (
    d &&
    !(
      (d.kind === "literal" &&
        typeof d.value === "string" &&
        Buffer.byteLength(d.value) <= 65536 &&
        !d.value.includes("\0")) ||
      (d.kind === "now" &&
        ["timestamptz", "timestamp", "date"].includes(c.type)) ||
      (d.kind === "uuid" && c.type === "uuid")
    )
  )
    throw new Error("Unsupported app column default.");
}
function parseDefault(
  expr: string,
  type: string,
): NonNullable<AppColumn["default"]> {
  if (["now()", "CURRENT_TIMESTAMP"].includes(expr)) return { kind: "now" };
  if (expr === "gen_random_uuid()") return { kind: "uuid" };
  if (/^(?:true|false|-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)$/.test(expr))
    return { kind: "literal", value: expr };
  // pg_get_expr deparses ordinary constants with standard_conforming_strings enabled. The
  // optional cast is checked against the trusted catalog type, never copied into the new schema.
  const m = /^'((?:[^']|'')*)'(?:::([a-z][a-z0-9 ]*))?$/.exec(expr);
  const aliases: Record<string, string[]> = {
    int2: ["smallint"],
    int4: ["integer"],
    int8: ["bigint"],
    timestamptz: ["timestamp with time zone"],
    timestamp: ["timestamp without time zone"],
    float4: ["real"],
    float8: ["double precision"],
    bool: ["boolean"],
  };
  if (m && (!m[2] || m[2] === type || aliases[type]?.includes(m[2])))
    return { kind: "literal", value: m[1]!.replaceAll("''", "'") };
  throw new Error("Unsupported app column default.");
}
export async function columnFeatures(
  r: QueryRunner,
  schema: string,
  c: AppColumn,
  expr: string | null,
  identity: string,
  seq: string | null,
) {
  if (!seq) {
    if (identity) throw new Error("Unbound identity column.");
    if (expr) c.default = parseDefault(expr, c.type);
    return;
  }
  const parts = seq.split(".");
  if (parts.length !== 2 || parts[0] !== schema)
    throw new Error("Unbound app sequence.");
  const name = parts[1]!,
    fq = quoted(schema) + "." + quoted(name);
  const serial = expr === "nextval('" + schema + "." + name + "'::regclass)";
  if (!(
    (serial && identity === "") ||
    (!expr && ["a", "d"].includes(identity))
  ))
    throw new Error("Unsupported generated column.");
  const rows = await r.query(
    `SELECT s.seqtypid::regtype::oid=t.oid AS matches,s.seqstart::text AS start,s.seqincrement::text AS step,s.seqmin::text AS min,s.seqmax::text AS max,s.seqcache::text AS cache,s.seqcycle AS cycle
    FROM pg_sequence s JOIN pg_type t ON t.typnamespace='pg_catalog'::regnamespace AND t.typname=$2 JOIN pg_class cl ON cl.oid=s.seqrelid JOIN pg_namespace n ON n.oid=cl.relnamespace WHERE s.seqrelid=$1::regclass AND cl.relowner=n.nspowner AND cl.relacl IS NULL AND cl.relpersistence='p' AND cl.reloptions IS NULL AND NOT EXISTS(SELECT 1 FROM pg_description d WHERE d.classoid='pg_class'::regclass AND d.objoid=cl.oid)`,
    [fq, c.type],
  );
  if (rows.length !== 1 || !rows[0].matches)
    throw new Error("Unsupported app-owned sequence.");
  const { matches, ...options } = rows[0];
  const [state] = await r.query(
    `SELECT last_value::text AS last,is_called AS called FROM ${fq}`,
  );
  c.sequence = {
    name,
    kind: serial ? "serial" : identity === "a" ? "always" : "byDefault",
    ...options,
    ...state,
  };
}
export async function columnDefinition(
  r: QueryRunner,
  schema: string,
  c: AppColumn,
  preview: boolean,
) {
  let sql = quoted(c.name) + " pg_catalog." + quoted(c.type);
  if (c.sequence) {
    const s = c.sequence,
      fq = schema + "." + quoted(s.name),
      options = `INCREMENT BY ${s.step} MINVALUE ${s.min} MAXVALUE ${s.max} START WITH ${s.start} CACHE ${s.cache} ${s.cycle ? "CYCLE" : "NO CYCLE"}`;
    if (s.kind === "serial") {
      await r.query(
        `CREATE ${preview ? "TEMP " : ""}SEQUENCE ${fq} AS pg_catalog.${quoted(c.type)} ${options}`,
      );
      sql += ` DEFAULT pg_catalog.nextval('${fq}'::pg_catalog.regclass)`;
    } else
      sql += ` GENERATED ${s.kind === "always" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY (SEQUENCE NAME ${fq} ${options})`;
  } else if (c.default) {
    if (c.default.kind === "literal") {
      const [row] = await r.query(
        "SELECT pg_catalog.quote_literal($1::text) AS literal",
        [c.default.value],
      );
      sql += " DEFAULT " + row.literal + "::pg_catalog." + quoted(c.type);
    } else
      sql +=
        c.default.kind === "now"
          ? " DEFAULT CURRENT_TIMESTAMP"
          : " DEFAULT pg_catalog.gen_random_uuid()";
  }
  return sql + (c.required ? " NOT NULL" : "");
}
export async function secondaryIndexes(
  r: QueryRunner,
  relation: string,
): Promise<AppIndex[]> {
  const rows = await r.query(
    `SELECT idx.relname AS name,i.indisunique AS unique,k.oid IS NOT NULL AS constraint,i.indnullsnotdistinct AS "nullsEqual",
    ARRAY(SELECT a.attname FROM unnest(i.indkey) WITH ORDINALITY col(num,pos) JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=col.num ORDER BY col.pos)::text[] AS columns,
    (am.amname='btree' AND NOT i.indisclustered AND NOT i.indisreplident AND i.indisready AND i.indisvalid AND i.indislive AND i.indnkeyatts=i.indnatts AND i.indpred IS NULL AND i.indexprs IS NULL
      AND idx.reltablespace=0 AND idx.reloptions IS NULL AND (k.oid IS NULL OR (k.contype='u' AND NOT k.condeferrable AND k.convalidated AND idx.relname=k.conname))
      AND NOT EXISTS(SELECT 1 FROM unnest(i.indoption) opt WHERE opt<>0)
      AND NOT EXISTS(SELECT 1 FROM unnest(i.indclass) op JOIN pg_opclass o ON o.oid=op WHERE NOT o.opcdefault)
      AND NOT EXISTS(SELECT 1 FROM unnest(i.indkey,i.indcollation) col(num,coll) JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=num WHERE a.attcollation<>coll)
      AND NOT EXISTS(SELECT 1 FROM pg_description d WHERE (d.classoid='pg_class'::regclass AND d.objoid=idx.oid) OR (d.classoid='pg_constraint'::regclass AND d.objoid=k.oid))) AS allowed
    FROM pg_index i JOIN pg_class idx ON idx.oid=i.indexrelid JOIN pg_am am ON am.oid=idx.relam LEFT JOIN pg_constraint k ON k.conindid=idx.oid AND k.conrelid=i.indrelid WHERE i.indrelid=$1::regclass AND NOT i.indisprimary ORDER BY idx.relname`,
    [relation],
  );
  return rows.map(({ allowed, ...index }: AppIndex & { allowed: boolean }) => {
    if (!allowed) throw new Error("Unsupported app index.");
    return index;
  });
}
export function checkIndexes(
  indexes: AppIndex[] | undefined,
  columns: AppColumn[],
) {
  if (indexes === undefined) return;
  if (!Array.isArray(indexes) || indexes.length > 256)
    throw new Error("Unsupported app index count.");
  for (const i of indexes) {
    quoted(i.name);
    if (
      !Array.isArray(i.columns) ||
      !i.columns.length ||
      i.columns.length > 32 ||
      !i.columns.every((k) => columns.some((c) => c.name === k)) ||
      typeof i.unique !== "boolean" ||
      typeof i.constraint !== "boolean" ||
      typeof i.nullsEqual !== "boolean" ||
      ((i.nullsEqual || i.constraint) && !i.unique)
    )
      throw new Error("Unsupported app index.");
  }
}
