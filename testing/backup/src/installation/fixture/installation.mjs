// Standalone synthetic storage adapter. It runs only in a test-owned mkdtemp, on SQLite.
// Its fixed schema models selected product links. No infrastructure or provider is contacted.
import assert from "node:assert/strict";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import {
  cp,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  transferKey,
  transferProvider,
} from "../../../../../services/everything/src/backup/adapter/portable-credentials.ts";

const [root, verb] = process.argv.slice(2);
const owner = "0eea9781-43ce-4ef5-ad5c-c2cde461564e";
const teammate = "4859c610-be37-4cc1-924f-c788a55e6938";
const app = "170b253d-57e1-4d46-af05-2681020be5cc";
const attachment = "b6370801-09d0-42b1-8eb4-33b5fffef203";
const attachmentPath = teammate + "/attachments/" + attachment + "/note.txt";
const content = Buffer.from("synthetic revision content\n");
const sha = (value) => createHash("sha256").update(value).digest("hex");
const bytesPath = "content/" + sha(content).slice(0, 2) + "/" + sha(content);
const areas = {
  everything: [
    "agents",
    "messages",
    "attachments",
    "general_settings",
    "updates",
    "agent_jobs",
    "agent_job_runs",
    "keys",
    "provider_connections",
  ],
  artifacts: [
    "artifacts",
    "artifact_revisions",
    "artifact_deployments",
    "app_api_keys",
  ],
  realm: ["subjects"],
  credentials: ["capability_values"],
  "fleet-definitions": ["definitions"],
  telemetry: ["events"],
  "app-databases": ["items"],
};
const trees = ["workspaces", "content", "app-disks", "images"];
const groups = [...Object.keys(areas), ...trees];
const fixedSchema = `
  CREATE TABLE subjects(id TEXT PRIMARY KEY);
  CREATE TABLE agents(id TEXT PRIMARY KEY,owner_id TEXT REFERENCES subjects(id),name TEXT,avatar_id TEXT,inference TEXT);
  CREATE TABLE messages(id TEXT PRIMARY KEY,agent_id TEXT REFERENCES agents(id),sequence INTEGER,text TEXT);
  CREATE TABLE attachments(id TEXT PRIMARY KEY,message_id TEXT REFERENCES messages(id),path TEXT);
  CREATE TABLE general_settings(id TEXT PRIMARY KEY,owner_id TEXT,teammate_order TEXT);
  CREATE TABLE updates(id TEXT PRIMARY KEY,message_id TEXT REFERENCES messages(id),read_at TEXT);
  CREATE TABLE agent_jobs(id TEXT PRIMARY KEY,agent_id TEXT REFERENCES agents(id),schedule TEXT);
  CREATE TABLE agent_job_runs(id TEXT PRIMARY KEY,job_id TEXT REFERENCES agent_jobs(id),status TEXT);
  CREATE TABLE keys(id TEXT PRIMARY KEY,owner_id TEXT,type TEXT,encrypted_material TEXT,deleted_at TEXT);
  CREATE TABLE provider_connections(id TEXT PRIMARY KEY,owner_id TEXT,provider TEXT,configured INTEGER,encrypted_credential TEXT,encrypted_pending TEXT,verified_at TEXT,last_checked_at TEXT,verification_error TEXT,account TEXT);
  CREATE TABLE artifacts(id TEXT PRIMARY KEY,owner_id TEXT REFERENCES subjects(id),created_by_id TEXT REFERENCES agents(id),running INTEGER,visibility TEXT);
  CREATE TABLE artifact_revisions(id TEXT PRIMARY KEY,artifact_id TEXT REFERENCES artifacts(id),sha256 TEXT);
  CREATE TABLE artifact_deployments(id TEXT PRIMARY KEY,artifact_id TEXT REFERENCES artifacts(id),image_digest TEXT);
  CREATE TABLE capability_values(id TEXT PRIMARY KEY,artifact_id TEXT REFERENCES artifacts(id),sealed TEXT);
  CREATE TABLE app_api_keys(id TEXT PRIMARY KEY,artifact_id TEXT REFERENCES artifacts(id),key_hash TEXT);
  CREATE TABLE items(id TEXT PRIMARY KEY,artifact_id TEXT REFERENCES artifacts(id),value TEXT);
  CREATE TABLE definitions(id TEXT PRIMARY KEY,privileged INTEGER,automation TEXT);
  CREATE TABLE events(id TEXT PRIMARY KEY,owner_id TEXT,title TEXT);
  CREATE TABLE browser_sessions(id TEXT PRIMARY KEY,grant_value TEXT);
`;
const input =
  JSON.parse(
    await Array.fromAsync(process.stdin).then(
      (b) => Buffer.concat(b).toString() || "{}",
    ),
  ) ?? {};
const text = (file) => readFile(file, "utf8");
const activeId = () => text(join(root, "active"));
const generation = (id) => join(root, "generations", id);
const local = async () => JSON.parse(await text(join(root, "bindings")));
const projection = input.directory;
const account = async () => cipher(Buffer.from((await local()).key, "base64"));
const archiveCipher = () =>
  cipher(
    Buffer.from(
      hkdfSync(
        "sha256",
        Buffer.from(input.recoveryKey, "base64url"),
        Buffer.alloc(0),
        "Everything fixture portable fields v1",
        32,
      ),
    ),
  );

// The fixture cipher implements the same SecretCipher contract with ephemeral, independent keys.
function cipher(key) {
  return {
    async seal(value) {
      const iv = randomBytes(12),
        enc = createCipheriv("aes-256-gcm", key, iv);
      return Buffer.concat([
        iv,
        enc.update(value),
        enc.final(),
        enc.getAuthTag(),
      ]).toString("base64");
    },
    async open(value) {
      const raw = Buffer.from(value, "base64"),
        dec = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
      dec.setAuthTag(raw.subarray(-16));
      return Buffer.concat([
        dec.update(raw.subarray(12, -16)),
        dec.final(),
      ]).toString();
    },
  };
}
function dbAt(dir, create = false) {
  const db = new DatabaseSync(join(dir, "data.sqlite"), {
    enableExtensionLoading: false,
  });
  if (create) db.exec(fixedSchema);
  db.exec("PRAGMA foreign_keys=ON");
  return db;
}
async function put(base, name, data) {
  await mkdir(join(base, name, ".."), { recursive: true, mode: 0o700 });
  await writeFile(join(base, name), data, { mode: 0o600 });
}
async function syncFile(path) {
  const file = await open(path, "r");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}
async function switchTo(id) {
  await put(root, "active.new", id);
  await syncFile(join(root, "active.new"));
  await rename(join(root, "active.new"), join(root, "active"));
  await syncFile(root);
}
async function seed() {
  const id = randomUUID(),
    dir = generation(id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await put(root, "active", id);
  const bindings = {
    origin: "https://" + input.site + ".invalid",
    namespace: input.site,
    storageClass: "fixture-" + input.site,
    podUID: input.site === "source" ? 1000 : 4111,
    key: randomBytes(32).toString("base64"),
  };
  await put(root, "bindings", JSON.stringify(bindings));
  await put(root, "workers/retained", input.site);
  const localCipher = await account();
  const db = dbAt(dir, true);
  function add(table, ...values) {
    db.prepare(
      "INSERT INTO " +
        table +
        " VALUES (" +
        values.map(() => "?").join(",") +
        ")",
    ).run(...values);
  }
  add("subjects", owner);
  add(
    "agents",
    teammate,
    owner,
    input.site + " teammate",
    "fixture-avatar",
    "fixture-model",
  );
  add("messages", "message", teammate, 932, "snapshot message");
  add("attachments", attachment, "message", "/workspace/" + attachmentPath);
  add("general_settings", "settings", owner, JSON.stringify([teammate]));
  add("updates", "update", "message", "2026-01-01");
  add("agent_jobs", "job", teammate, "daily");
  add("agent_job_runs", "run", "job", "succeeded");
  add(
    "keys",
    "key",
    owner,
    "generic",
    await localCipher.seal("synthetic portable value"),
    null,
  );
  add(
    "provider_connections",
    "api",
    owner,
    "anthropic",
    1,
    await localCipher.seal(
      JSON.stringify({
        ownerId: owner,
        provider: "anthropic",
        value: { apiKey: "fixture-provider-key" },
      }),
    ),
    null,
    null,
    null,
    null,
    null,
  );
  add(
    "provider_connections",
    "oauth",
    owner,
    "chatgpt",
    1,
    "SYNTHETIC-OAUTH-CACHE",
    "SYNTHETIC-PENDING",
    null,
    null,
    null,
    "fixture user",
  );
  add("artifacts", app, owner, teammate, 0, "private");
  add("artifact_revisions", "rev", app, sha(content));
  const layer = Buffer.from("synthetic image layer");
  add("artifact_deployments", "release", app, sha(layer));
  await put(dir, "images/" + sha(layer), layer);
  const caller = "synthetic caller " + input.site;
  add("app_api_keys", "key", app, sha(caller));
  add("capability_values", "cap", app, await localCipher.seal(caller));
  add("items", "row", app, input.site + " database");
  add("definitions", "template", 0, "fixture automation");
  add("events", "event", owner, "fixture retained event");
  add("browser_sessions", "session", "SYNTHETIC-BROWSER-GRANT");
  db.close();
  await put(dir, "workspaces/" + attachmentPath, "snapshot attachment");
  await put(
    dir,
    "workspaces/" + teammate + "/.pi/sessions/main.jsonl",
    '{"type":"compaction","summary":"fixture history"}\n',
  );
  await put(
    dir,
    "workspaces/" + teammate + "/.pi/forks/main/private.jsonl",
    "fixture fork",
  );
  await put(dir, "workspaces/" + teammate + "/.project", "dotfile");
  await put(dir, "workspaces/shared/shared.txt", "shared");
  await put(dir, "content/" + bytesPath, content);
  await put(dir, "app-disks/" + app + "/notes", input.site + " disk");
  if (input.large) {
    // More than the application's 25 MiB attachment limit; only 1 MiB occupies JS memory at a time.
    const stream = createWriteStream(join(dir, "workspaces/shared/data.bin"), {
      mode: 0o600,
    });
    for (let i = 0; i < 26; i++) {
      if (!stream.write(randomBytes(1024 * 1024))) await once(stream, "drain");
    }
    stream.end();
    await once(stream, "finish");
  }
}
async function transform(table, row, source, dest) {
  if (table === "keys") return transferKey(row, source, dest);
  if (table === "provider_connections") {
    const result = await transferProvider(row, source, dest);
    return { ...result, configured: Number(result.configured) };
  }
  if (table === "capability_values")
    return { ...row, sealed: await dest.seal(await source.open(row.sealed)) };
  return row;
}
async function capture(dir, out, key) {
  await mkdir(out, { mode: 0o700 });
  const db = dbAt(dir);
  const site = await account();
  db.exec("BEGIN");
  try {
    for (const [area, tables] of Object.entries(areas)) {
      await mkdir(join(out, area), { mode: 0o700 });
      for (const table of tables) {
        const stream = createWriteStream(join(out, area, table + ".ndjson"), {
          mode: 0o600,
          flags: "wx",
        });
        for (const row of db
          .prepare("SELECT * FROM " + table + " ORDER BY id")
          .iterate()) {
          const data =
            JSON.stringify(await transform(table, row, site, key)) + "\n";
          if (!stream.write(data)) await once(stream, "drain");
        }
        stream.end();
        await once(stream, "finish");
      }
    }
  } finally {
    db.close();
  }
  for (const tree of trees)
    await cp(join(dir, tree), join(out, tree), { recursive: true });
}
async function load(dir, from, key) {
  await mkdir(dir, { mode: 0o700 });
  const db = dbAt(dir, true);
  const site = await account();
  db.exec("BEGIN; PRAGMA defer_foreign_keys=ON");
  try {
    for (const [area, tables] of Object.entries(areas)) {
      assert.deepEqual(
        (await readdir(join(from, area))).sort(),
        tables.map((t) => t + ".ndjson").sort(),
      );
      for (const table of tables) {
        const fields = db
          .prepare("pragma table_info(" + table + ")")
          .all()
          .map((c) => c.name);
        const insert = db.prepare(
          "INSERT INTO " +
            table +
            " VALUES (" +
            fields.map(() => "?").join(",") +
            ")",
        );
        const reader = createInterface({
          input: createReadStream(join(from, area, table + ".ndjson")),
          crlfDelay: Infinity,
        });
        for await (const line of reader) {
          const row = await transform(table, JSON.parse(line), key, site);
          assert.deepEqual(Object.keys(row).sort(), [...fields].sort());
          insert.run(...fields.map((f) => row[f]));
        }
      }
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  for (const tree of trees)
    await cp(join(from, tree), join(dir, tree), { recursive: true });
}
async function verify(dir) {
  const db = dbAt(dir);
  const row = (q) => db.prepare(q).get();
  try {
    const message = row(
      "SELECT a.owner_id,a.avatar_id,a.inference,m.text,t.path FROM agents a JOIN messages m ON m.agent_id=a.id JOIN attachments t ON t.message_id=m.id",
    );
    assert.equal(message.owner_id, owner);
    assert.equal(message.avatar_id, "fixture-avatar");
    assert.equal(message.inference, "fixture-model");
    assert.equal(message.text, "snapshot message");
    assert.equal(message.path, "/workspace/" + attachmentPath);
    assert.equal(
      await text(join(dir, "workspaces", attachmentPath)),
      "snapshot attachment",
    );
    assert.match(
      await text(join(dir, "workspaces", teammate, ".pi/sessions/main.jsonl")),
      /compaction/,
    );
    assert.equal(
      await text(
        join(dir, "workspaces", teammate, ".pi/forks/main/private.jsonl"),
      ),
      "fixture fork",
    );
    assert.equal(
      await text(join(dir, "workspaces", teammate, ".project")),
      "dotfile",
    );
    assert.equal(
      await text(join(dir, "workspaces/shared/shared.txt")),
      "shared",
    );
    assert.equal(
      row(
        "SELECT status FROM agent_job_runs JOIN agent_jobs ON job_id=agent_jobs.id",
      ).status,
      "succeeded",
    );
    assert.equal(row("SELECT read_at FROM updates").read_at, "2026-01-01");
    assert.equal(
      row("SELECT automation FROM definitions").automation,
      "fixture automation",
    );
    assert.equal(
      row("SELECT title FROM events").title,
      "fixture retained event",
    );
    assert.equal(row("SELECT count(*) n FROM browser_sessions").n, 0);
    const c = await account();
    assert.equal(
      await c.open(
        row("SELECT encrypted_material FROM keys").encrypted_material,
      ),
      "synthetic portable value",
    );
    assert.equal(
      JSON.parse(
        await c.open(
          row(
            "SELECT encrypted_credential FROM provider_connections WHERE id='api'",
          ).encrypted_credential,
        ),
      ).value.apiKey,
      "fixture-provider-key",
    );
    const oauth = row("SELECT * FROM provider_connections WHERE id='oauth'");
    assert.equal(oauth.configured, 0);
    assert.equal(oauth.encrypted_pending, null);
    assert.deepEqual(
      JSON.parse(await c.open(oauth.encrypted_credential)).value,
      {},
    );
    const appRow = row(
      "SELECT a.visibility,a.running,r.sha256,d.image_digest FROM artifacts a JOIN artifact_revisions r ON r.artifact_id=a.id JOIN artifact_deployments d ON d.artifact_id=a.id",
    );
    assert.equal(appRow.visibility, "private");
    assert.equal(appRow.running, 0);
    assert.equal(
      sha(await readFile(join(dir, "content", bytesPath))),
      appRow.sha256,
    );
    assert.equal(
      sha(await readFile(join(dir, "images", appRow.image_digest))),
      appRow.image_digest,
    );
    const capability = await c.open(
      row("SELECT sealed FROM capability_values").sealed,
    );
    assert.equal(
      row("SELECT key_hash FROM app_api_keys").key_hash,
      sha(capability),
    );
    return {
      caller: capability,
      db: row("SELECT value FROM items").value,
      disk: await text(join(dir, "app-disks", app, "notes")),
    };
  } finally {
    db.close();
  }
}
async function counts(dir) {
  // The fixture's preflight accounts for every logical table and actual regular file.
  const out = Object.fromEntries(
    groups.map((g) => [g, { files: 0, directories: 1, bytes: 0 }]),
  );
  const db = dbAt(dir);
  for (const [area, tables] of Object.entries(areas)) {
    for (const table of tables) {
      out[area].files++;
      for (const row of db.prepare("SELECT * FROM " + table).iterate())
        out[area].bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    }
  }
  db.close();
  for (const tree of trees) {
    async function walk(p) {
      for (const e of await readdir(p, { withFileTypes: true })) {
        const file = join(p, e.name);
        if (e.isDirectory()) {
          out[tree].directories++;
          await walk(file);
        } else {
          out[tree].files++;
          out[tree].bytes += (await stat(file)).size;
        }
      }
    }
    await walk(join(dir, tree));
  }
  return out;
}

switch (verb) {
  case "seed":
    await seed();
    break;
  case "recover": {
    const journal = await text(join(root, "restore-journal")).catch((error) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (journal) {
      const { previous, candidate } = JSON.parse(journal);
      assert.match(previous, /^[0-9a-f-]{36}$/);
      assert.match(candidate, /^[0-9a-f-]{36}$/);
      await switchTo(previous);
      await rm(generation(candidate), { recursive: true, force: true });
      await rm(join(root, "restore-journal"));
      await syncFile(root);
    }
    break;
  }
  case "capture":
    await capture(generation(await activeId()), projection, archiveCipher());
    break;
  case "prepare": {
    const revision = await activeId();
    const stage = join(projection, "..", "candidate");
    await load(stage, projection, archiveCipher());
    await verify(stage);
    const fs = await statfs(root);
    const requiredBytes = Object.values(input.inventory.stores).reduce(
      (n, g) => n + g.bytes,
      0,
    );
    console.log(
      JSON.stringify({
        revision,
        existing: await counts(generation(revision)),
        requiredBytes,
        availableBytes: fs.bavail * fs.bsize,
        reconnect: ["ChatGPT"],
      }),
    );
    break;
  }
  case "replace": {
    assert.equal(await activeId(), input.revision);
    const id = randomUUID();
    await put(
      root,
      "restore-journal",
      JSON.stringify({ previous: input.revision, candidate: id }),
    );
    await syncFile(join(root, "restore-journal"));
    await syncFile(root);
    await rename(join(projection, "..", "candidate"), generation(id));
    await syncFile(join(root, "generations"));
    await switchTo(id);
    // Simulate driver death after the candidate is selected, before the durable commit point.
    if (
      await stat(join(root, "interrupt")).then(
        () => true,
        () => false,
      )
    )
      process.exit(19);
    await rm(join(root, "restore-journal"));
    await syncFile(root);
    break;
  }
  case "change": {
    const id = randomUUID(),
      dir = generation(id);
    await cp(generation(await activeId()), dir, { recursive: true });
    const db = dbAt(dir);
    db.prepare("UPDATE messages SET text=?").run("later message");
    db.close();
    await put(dir, "workspaces/" + attachmentPath, "later attachment");
    await put(dir, "workspaces/shared/later", "later-only");
    await put(root, "active.new", id);
    await rename(join(root, "active.new"), join(root, "active"));
    break;
  }
  case "check": {
    const dir = generation(await activeId());
    const appState = await verify(dir);
    assert.deepEqual(appState, {
      caller: "synthetic caller source",
      db: "source database",
      disk: "source disk",
    });
    assert.equal(
      (await stat(join(dir, "workspaces/shared/data.bin"))).size,
      26 * 1024 * 1024,
    );
    assert.equal(
      await stat(join(dir, "workspaces/shared/later")).then(
        () => true,
        () => false,
      ),
      false,
    );
    const site = await local();
    assert.equal(site.origin, "https://" + input.site + ".invalid");
    assert.equal(await text(join(root, "workers/retained")), input.site);
    assert.equal(site.podUID, input.site === "source" ? 1000 : 4111);
    break;
  }
  default:
    throw new Error("Unknown test operation");
}
