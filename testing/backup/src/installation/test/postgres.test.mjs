// Optional integration proof for the real catalog commands. All databases are created under
// mkdtemp. The server listens on a private Unix socket and never accepts TCP connections.
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const repo = fileURLToPath(new URL("../../../../../", import.meta.url));
const tools = ["initdb", "pg_ctl", "createdb", "psql"];
const hasTools = tools.every(
  (tool) => spawnSync(tool, ["--version"], { timeout: 2000 }).status === 0,
);
test(
  "real migrated PostgreSQL catalog with different installation keys",
  {
    skip: hasTools ? false : "isolated PostgreSQL binaries unavailable",
    timeout: 120000,
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "evb-pg-"));
    const env = {
      PATH: process.env.PATH,
      LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
      HOME: root,
      PGHOST: root,
      PGUSER: "backup_fixture",
      PGPORT: "34675",
      PGDATABASE: "postgres",
    };
    const source = "backup_source_" + randomBytes(16).toString("hex");
    const stage = "backup_stage_" + randomBytes(16).toString("hex");
    const recoveryKey = randomBytes(32).toString("base64url");
    const local = new Map(
      [source, stage].map((db) => [db, randomBytes(32).toString("base64")]),
    );
    function run(command, args, extra = {}, input) {
      const r = spawnSync(command, args, {
        env: { ...env, ...extra },
        input,
        encoding: "utf8",
        timeout: 25000,
      });
      assert.equal(
        r.status,
        0,
        "Isolated " + command.split("/").pop() + " failed",
      );
      return r.stdout;
    }
    let started = false;
    try {
      run("initdb", [
        "-D",
        join(root, "pg"),
        "--auth-local=trust",
        "--auth-host=reject",
        "--no-locale",
        "-U",
        env.PGUSER,
      ]);
      run("pg_ctl", [
        "-D",
        join(root, "pg"),
        "-l",
        join(root, "server.log"),
        "-o",
        `-c listen_addresses='' -k '${root}' -p ${env.PGPORT}`,
        "-w",
        "start",
      ]);
      started = true;
      const { createApplicationDatabase } = await import(
        join(
          repo,
          "services/everything/build/persistence/factory/application-database.js",
        )
      );
      const { SessionCipher } = await import(
        join(repo, "lib/security/build/session/service/session-cipher.js")
      );
      const owner = randomUUID(),
        teammate = randomUUID(),
        keyID = randomUUID();
      for (const name of [source, stage]) {
        run("createdb", [name]);
        const db = createApplicationDatabase({
          databaseUrl:
            "postgresql://backup_fixture@localhost:" + env.PGPORT + "/" + name,
          databasePassword: "fixture-unused",
        });
        db.setOptions({
          host: root,
          port: Number(env.PGPORT),
          username: env.PGUSER,
        });
        await db.initialize();
        try {
          await db.runMigrations();
          if (name === source) {
            await db.query(
              "INSERT INTO agents(id,owner_id,name,system_prompt) VALUES ($1,$2,'Fixture','Fixture')",
              [teammate, owner],
            );
            await db.query(
              "INSERT INTO messages(id,agent_id,role,text) VALUES ($1,$2,'user','fixture message')",
              [randomUUID(), teammate],
            );
            await db.query(
              "SELECT setval(pg_get_serial_sequence('messages','sequence'),9007199254740993,true)",
            );
            await db.query(
              "INSERT INTO keys(id,owner_id,type,name,encrypted_material,value_id) VALUES ($1,$2,'generic','Fixture',$3,$4)",
              [
                keyID,
                owner,
                await new SessionCipher(local.get(name)).seal("fixture value"),
                randomUUID(),
              ],
            );
            await db.query(
              "INSERT INTO browser_sessions(id,owner_id,token_hash,encrypted_grant,expires_at) VALUES ($1,$2,'fixture','fixture',now())",
              [randomUUID(), owner],
            );
          }
        } finally {
          await db.destroy();
        }
      }
      const entry = join(
        repo,
        "services/everything/build/backup/bootstrap/offline-catalog.js",
      );
      for (const [mode, name] of [
        ["capture", source],
        ["stage", stage],
      ]) {
        run(
          process.execPath,
          [entry, mode, join(root, "catalog")],
          {
            BACKUP_DATABASE_URL:
              "postgresql://backup_fixture@localhost:" +
              env.PGPORT +
              "/" +
              name,
            BACKUP_DATABASE_SOCKET: root,
            BACKUP_DATABASE_PASSWORD: "fixture-unused",
            SESSION_ENCRYPTION_KEY: local.get(name),
          },
          recoveryKey,
        );
      }
      const sql = (q) => run("psql", ["-XAt", "-d", stage, "-c", q]).trim();
      assert.equal(sql("SELECT text FROM messages"), "fixture message");
      assert.equal(sql("SELECT count(*) FROM browser_sessions"), "0");
      assert.equal(
        sql("SELECT nextval(pg_get_serial_sequence('messages','sequence'))"),
        "9007199254740994",
      );
      assert.equal(
        await new SessionCipher(local.get(stage)).open(
          sql("SELECT encrypted_material FROM keys"),
        ),
        "fixture value",
      );
    } finally {
      if (started)
        run("pg_ctl", [
          "-D",
          join(root, "pg"),
          "-m",
          "immediate",
          "-w",
          "stop",
        ]);
      await rm(root, { recursive: true, force: true });
    }
  },
);
