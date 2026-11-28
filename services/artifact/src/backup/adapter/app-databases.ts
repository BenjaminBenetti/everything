import {
  resolvePrepared,
  transactionVote,
} from "@everything/persistence/backup-owner";
import { createHash } from "node:crypto";
import { mkdir, open, readdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import type { DataSource, QueryRunner } from "typeorm";
import {
  records,
  writeRecord,
  maxRecordBytes,
} from "@everything/persistence/backup-records";
import type { OwnerTransfer } from "@everything/persistence/backup-owner";
import { databaseRoleName } from "../../cluster/model/cluster-names.js";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const types = new Set([
  "bool",
  "int2",
  "int4",
  "int8",
  "float4",
  "float8",
  "text",
  "uuid",
  "bytea",
  "timestamp",
  "timestamptz",
  "date",
  "json",
  "jsonb",
  "numeric",
]);
interface Column {
  name: string;
  type: string;
  required: boolean;
}
interface Table {
  name: string;
  columns: Column[];
  primary?: { name: string; columns: string[] };
}
interface App {
  id: string;
  tables: Table[];
}

function quoted(name: string) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name))
    throw new Error("Unsupported app database identifier.");
  return '"' + name + '"';
}
function transactionName(id: string) {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("Invalid decision.");
  return "evb_app_data_" + id;
}
function checkTable(table: Table) {
  quoted(table.name);
  if (
    !Array.isArray(table.columns) ||
    !table.columns.length ||
    table.columns.length > 1600
  )
    throw new Error("Unsupported column count.");
  if (table.primary) {
    quoted(table.primary.name);
    const keys = table.primary.columns;
    if (
      !Array.isArray(keys) ||
      !keys.length ||
      new Set(keys).size !== keys.length ||
      !keys.every((name) =>
        table.columns.some((c) => c.name === name && c.required),
      )
    )
      throw new Error("Unsupported primary key.");
  }
  for (const col of table.columns) {
    quoted(col.name);
    if (!types.has(col.type) || typeof col.required !== "boolean")
      throw new Error("Unsupported app column.");
  }
}

/** Portable data-only subset for release-owned app schemas. A schema using a SQL program, custom
 * type, index, default, policy or constraint outside the supported layout requires review. No
 * archive SQL, role, password, endpoint or type expression is executed. */
export class AppDatabases implements OwnerTransfer {
  constructor(
    private readonly db: DataSource,
    private readonly artifacts: DataSource,
  ) {}

  private async transaction<T>(
    work: (r: QueryRunner) => Promise<T>,
    decision?: { validate: true } | { id: string },
  ) {
    const r = this.db.createQueryRunner();
    try {
      await r.connect();
      await r.startTransaction("REPEATABLE READ");
      await r.query("SET LOCAL search_path = pg_catalog");
      await r.query("SET LOCAL timezone = 'UTC'");
      await r.query("SET LOCAL lock_timeout = '5s'");
      const [identity] = await r.query(
        "SELECT current_database() AS db, current_user AS role",
      );
      if (identity.db !== "artifact_data" || identity.role !== "artifact")
        throw new Error("Unexpected app database owner.");
      if (!decision) await r.query("SET TRANSACTION READ ONLY");
      const result = await work(r);
      if (!decision || "validate" in decision) await r.rollbackTransaction();
      else
        await r.query(`PREPARE TRANSACTION '${transactionName(decision.id)}'`);
      return result;
    } catch (error) {
      if (r.isTransactionActive) await r.rollbackTransaction();
      throw error;
    } finally {
      await r.release();
    }
  }

  private async apps(
    r: QueryRunner,
    known: Map<string, string>,
  ): Promise<App[]> {
    const unclassified = await r.query(`SELECT 1 FROM pg_largeobject_metadata
      UNION ALL SELECT 1 FROM pg_depend WHERE refclassid='pg_namespace'::regclass AND refobjid='public'::regnamespace AND deptype='n'
      UNION ALL SELECT 1 FROM pg_event_trigger
      UNION ALL SELECT 1 FROM pg_publication
      LIMIT 1`);
    if (unclassified.length)
      throw new Error("Unclassified app database storage.");
    const schemas: { name: string; owner: string; acl: boolean }[] =
      await r.query(`SELECT nspname AS name, pg_get_userbyid(nspowner) AS owner, nspacl IS NOT NULL AS acl
      FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema') ORDER BY nspname`);
    const result: App[] = [];
    for (const { name, owner, acl } of schemas) {
      if (!/^artifact_[a-f0-9]{32}$/.test(name) || name !== owner || acl)
        throw new Error("Unknown app schema.");
      const id = name
        .slice(9)
        .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
      if (!known.has(id)) throw new Error("Unbound app schema.");
      const unexpected = await r.query(
        `SELECT 1 FROM pg_depend WHERE refclassid='pg_namespace'::regclass
          AND refobjid=$1::text::regnamespace AND classid NOT IN ('pg_class'::regclass,'pg_type'::regclass,'pg_constraint'::regclass)
        UNION ALL SELECT 1 FROM pg_type WHERE typnamespace=$1::text::regnamespace AND typrelid=0 AND typelem=0
        UNION ALL SELECT 1 FROM pg_default_acl WHERE defaclnamespace=$1::text::regnamespace
        UNION ALL SELECT 1 FROM pg_roles p WHERE p.rolname=$1 AND (p.rolsuper OR p.rolcreatedb OR p.rolcreaterole OR p.rolbypassrls OR p.rolreplication
          OR p.rolconfig IS NOT NULL OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=p.oid OR (m.roleid=p.oid AND pg_get_userbyid(m.member)<>'artifact')))
        UNION ALL SELECT 1 FROM pg_description WHERE classoid='pg_namespace'::regclass AND objoid=$1::text::regnamespace
        UNION ALL SELECT 1 FROM pg_seclabel WHERE classoid='pg_namespace'::regclass AND objoid=$1::text::regnamespace
        LIMIT 1`,
        [name],
      );
      if (unexpected.length) throw new Error("Unsupported app schema objects.");
      const tables: Table[] = [];
      const relations = await r.query(
        `SELECT c.relname AS name, (c.relkind='r' AND c.relpersistence='p' AND c.relowner=n.nspowner
        AND NOT c.relrowsecurity AND NOT c.relforcerowsecurity AND NOT c.relispartition AND NOT c.relhassubclass AND NOT c.relhastriggers
        AND NOT c.relhasrules AND c.relacl IS NULL AND c.reloptions IS NULL
        AND c.reltablespace=0 AND c.relreplident='d' AND c.relam=(SELECT oid FROM pg_am WHERE amname='heap')) AS allowed
        FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid
        WHERE n.nspname=$1 AND NOT (c.relkind='i' AND EXISTS (
          SELECT 1 FROM pg_index i WHERE i.indexrelid=c.oid AND i.indisprimary)) ORDER BY c.relname`,
        [name],
      );
      for (const relation of relations) {
        if (!relation.allowed) throw new Error("Unsupported app relation.");
        const columns = await r.query(
          `SELECT a.attname AS name,t.typname AS type,a.attnotnull AS required,
          (t.typnamespace='pg_catalog'::regnamespace AND a.atttypmod=-1 AND a.attcollation=t.typcollation AND
           NOT a.atthasdef AND a.attidentity='' AND a.attgenerated='' AND a.attacl IS NULL AND a.attoptions IS NULL AND a.attstorage=t.typstorage AND a.attcompression='' AND a.attinhcount=0) AS allowed
          FROM pg_attribute a JOIN pg_type t ON t.oid=a.atttypid WHERE a.attrelid=$1::regclass
          AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`,
          [quoted(name) + "." + quoted(relation.name)],
        );
        const table: Table = {
          name: relation.name,
          columns: columns.map((c: Column & { allowed: boolean }) => {
            if (!c.allowed) throw new Error("Unsupported app column.");
            return { name: c.name, type: c.type, required: c.required };
          }),
        };
        const primary = await r.query(
          `SELECT k.conname AS name,
          ARRAY(SELECT a.attname FROM unnest(k.conkey) WITH ORDINALITY col(num,pos)
            JOIN pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=col.num ORDER BY col.pos)::text[] AS columns,
          (NOT k.condeferrable AND k.convalidated AND NOT i.indisclustered AND i.indisvalid AND i.indisready
           AND i.indnkeyatts=i.indnatts AND i.indpred IS NULL AND i.indexprs IS NULL
           AND idx.relname=k.conname AND idx.reltablespace=0 AND idx.reloptions IS NULL
           AND NOT EXISTS(SELECT 1 FROM unnest(i.indoption) opt WHERE opt<>0)
           AND NOT EXISTS(SELECT 1 FROM unnest(i.indclass) c JOIN pg_opclass op ON op.oid=c WHERE NOT op.opcdefault)
           AND NOT EXISTS(SELECT 1 FROM unnest(i.indkey,i.indcollation) col(num,coll)
              JOIN pg_attribute a ON a.attrelid=k.conrelid AND a.attnum=col.num WHERE a.attcollation<>col.coll)
           AND NOT EXISTS(SELECT 1 FROM pg_description d WHERE (d.classoid='pg_class'::regclass AND d.objoid=idx.oid) OR (d.classoid='pg_constraint'::regclass AND d.objoid=k.oid))) AS allowed
          FROM pg_constraint k JOIN pg_index i ON i.indexrelid=k.conindid JOIN pg_class idx ON idx.oid=k.conindid
          WHERE k.conrelid=$1::regclass AND k.contype='p'`,
          [quoted(name) + "." + quoted(table.name)],
        );
        if (primary.length) {
          if (primary.length !== 1 || !primary[0].allowed)
            throw new Error("Unsupported app primary key.");
          table.primary = {
            name: primary[0].name,
            columns: primary[0].columns,
          };
        }
        checkTable(table);
        const unsupported = await r.query(
          `SELECT 1 FROM pg_constraint WHERE conrelid=$1::regclass AND contype NOT IN ('n','p')
          UNION ALL SELECT 1 FROM pg_description WHERE classoid='pg_class'::regclass AND objoid=$1::regclass
          UNION ALL SELECT 1 FROM pg_seclabel WHERE classoid='pg_class'::regclass AND objoid=$1::regclass
          UNION ALL SELECT 1 FROM pg_policy WHERE polrelid=$1::regclass
          UNION ALL SELECT 1 FROM pg_depend WHERE classid='pg_class'::regclass AND objid=$1::regclass AND deptype='e'
          LIMIT 1`,
          [quoted(name) + "." + quoted(table.name)],
        );
        if (unsupported.length) throw new Error("Unsupported table metadata.");
        tables.push(table);
      }
      result.push({ id, tables });
    }
    return result;
  }

  private async known() {
    const rows: { id: string; owner_id: string }[] = await this.artifacts.query(
      "SELECT id,owner_id FROM public.artifacts WHERE kind='dynamic'",
    );
    return new Map(rows.map((row) => [row.id, row.owner_id]));
  }

  private async visit(directory?: string) {
    const known = await this.known();
    return this.transaction(async (r) => {
      const apps = await this.apps(r, known);
      const digest = createHash("sha256");
      const totals = { files: 0, directories: 1, bytes: 0 };
      const file = directory
        ? await open(join(directory, "schemas"), "wx", 0o600)
        : undefined;
      async function record(text: string) {
        if (Buffer.byteLength(text) > maxRecordBytes)
          throw new Error("App record exceeds size limit.");
        digest.update(String(Buffer.byteLength(text)) + ":").update(text);
        totals.files++;
        totals.bytes += Buffer.byteLength(text);
        if (file) await writeRecord(file, text);
      }
      try {
        await record(JSON.stringify(apps));
        for (const app of apps) {
          const role = quoted(databaseRoleName(app.id));
          await r.query("SET LOCAL ROLE " + role);
          for (const table of app.tables) {
            await r.query(`DECLARE app_rows NO SCROLL CURSOR FOR SELECT CASE WHEN octet_length(doc)<=${maxRecordBytes} THEN doc END AS doc FROM
              (SELECT row_to_json(t)::text AS doc FROM ${role}.${quoted(table.name)} t ORDER BY ctid) rows`);
            for (;;) {
              const rows = await r.query("FETCH FORWARD 1 FROM app_rows");
              if (!rows.length) break;
              if (typeof rows[0].doc !== "string")
                throw new Error("App row exceeds size limit.");
              await record(rows[0].doc);
            }
            await r.query("CLOSE app_rows");
            await record("null");
          }
          await r.query("RESET ROLE");
        }
        await file?.sync();
        return { revision: digest.digest("hex"), totals };
      } finally {
        await file?.close();
      }
    });
  }

  inspect() {
    return this.visit();
  }
  async capture(directory: string) {
    await mkdir(directory, { mode: 0o700 });
    await this.visit(directory);
  }

  async stage(
    directory: string,
    decision: { validate: true } | { id: string },
  ) {
    if ((await readdir(directory)).join() !== "schemas")
      throw new Error("Unknown app database contents.");
    // Incoming app IDs come from the authenticated projection. The release prepares this owner
    // before the app catalog so existing local identities remain available for ownership checks.
    const incoming = new Map<string, string>();
    for await (const raw of records(
      join(dirname(directory), "artifacts", "artifacts.rows"),
    )) {
      const app = JSON.parse(raw);
      if (
        app.kind === "dynamic" &&
        typeof app.id === "string" &&
        uuid.test(app.id) &&
        typeof app.owner_id === "string"
      )
        incoming.set(app.id, app.owner_id);
    }
    const input = records(join(directory, "schemas"));
    try {
      const header = await input.next();
      if (header.done) throw new Error("Missing app database header.");
      const apps: App[] = JSON.parse(header.value);
      if (!Array.isArray(apps) || apps.length > incoming.size)
        throw new Error("Invalid app database inventory.");
      const ids = new Set<string>();
      for (const app of apps) {
        if (
          !incoming.has(app.id) ||
          ids.has(app.id) ||
          !Array.isArray(app.tables)
        )
          throw new Error("Unknown app database.");
        ids.add(app.id);
        for (const table of app.tables) checkTable(table);
      }
      const known = await this.known();
      for (const [id, owner] of incoming)
        if (known.has(id) && known.get(id) !== owner)
          throw new Error("App ownership conflicts with the destination.");
      return await this.transaction(async (r) => {
        const previous = await this.apps(r, known);
        const preview = "validate" in decision;
        for (const app of preview ? [] : previous) {
          const role = quoted(databaseRoleName(app.id));
          // Drop only previously classified simple tables. RESTRICT refuses outside dependencies.
          for (const table of app.tables)
            await r.query(`DROP TABLE ${role}.${quoted(table.name)} RESTRICT`);
          await r.query(`DROP SCHEMA ${role} RESTRICT`);
          if (!ids.has(app.id)) {
            await r.query(
              `REVOKE CONNECT ON DATABASE artifact_data FROM ${role}`,
            );
            await r.query(`DROP ROLE ${role}`);
          }
        }
        for (const app of apps) {
          const name = databaseRoleName(app.id),
            role = quoted(name);
          const existing = await r.query(
            "SELECT rolsuper,rolcreaterole,rolcreatedb,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1",
            [name],
          );
          if (existing.length) {
            if (
              !previous.some((p) => p.id === app.id) ||
              Object.values(existing[0]).some(Boolean)
            )
              throw new Error("Conflicting app database role.");
          } else if (!preview) {
            await r.query(`CREATE ROLE ${role} NOLOGIN CONNECTION LIMIT 20`);
            await r.query(`GRANT ${role} TO CURRENT_USER`);
          }
          if (!preview) {
            await r.query(`CREATE SCHEMA ${role} AUTHORIZATION ${role}`);
            await r.query(`GRANT CONNECT ON DATABASE artifact_data TO ${role}`);
            await r.query(
              `ALTER ROLE ${role} IN DATABASE artifact_data SET search_path=${role}`,
            );
            await r.query("SET LOCAL ROLE " + role);
          }
          for (const table of app.tables) {
            const columns = table.columns.map(
              (c) =>
                quoted(c.name) +
                " pg_catalog." +
                quoted(c.type) +
                (c.required ? " NOT NULL" : ""),
            );
            if (table.primary)
              columns.push(
                "CONSTRAINT " +
                  quoted(table.primary.name) +
                  " PRIMARY KEY (" +
                  table.primary.columns.map(quoted).join(",") +
                  ")",
              );
            const target =
              (preview ? "pg_temp" : role) + "." + quoted(table.name);
            await r.query(
              `CREATE ${preview ? "TEMP " : ""}TABLE ${target} (${columns.join(",")})`,
            );
            for (;;) {
              const row = await input.next();
              if (row.done) throw new Error("Incomplete app data.");
              if (row.value === "null") break;
              const doc = JSON.parse(row.value);
              if (
                !doc ||
                Array.isArray(doc) ||
                Object.keys(doc).length !== table.columns.length ||
                !table.columns.every((c) => Object.hasOwn(doc, c.name))
              )
                throw new Error("Invalid app row.");
              await r.query(
                `INSERT INTO ${target} SELECT * FROM json_populate_record(NULL::${target},$1::json)`,
                [row.value],
              );
            }
          }
          if (preview) {
            for (const table of app.tables)
              await r.query("DROP TABLE pg_temp." + quoted(table.name));
          } else await r.query("RESET ROLE");
        }
        if (!(await input.next()).done)
          throw new Error("Unexpected trailing app records.");
        return preview ? undefined : await transactionVote(r);
      }, decision);
    } finally {
      await input.return(undefined);
    }
  }

  resolve(id: string, commit: boolean, vote?: string) {
    return resolvePrepared(this.db, transactionName(id), commit, vote);
  }
}
