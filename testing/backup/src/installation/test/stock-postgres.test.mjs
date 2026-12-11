// Two independently initialized release databases, sequentially online on private Unix sockets.
// Run after building the Everything and artifact services, with extracted PG binaries on PATH.
import { emptyReleaseStores } from "../fixture/empty-release-stores.mjs";
import { settingsRequests } from "../fixture/settings-requests.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  rm,
  readFile,
  stat,
  readdir,
  writeFile,
} from "node:fs/promises";
import { once } from "node:events";
import { request } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const repo = fileURLToPath(new URL("../../../../../", import.meta.url));
const binaries = ["initdb", "pg_ctl", "psql"].every(
  (p) => spawnSync(p, ["--version"]).status === 0,
);
// STOCK_BACKUP_PROTECTION=password repeats the proof with a backup password (format 2). The
// helper then hands every owner a fresh random root key in place of the recovery key.
const protectedByPassword = process.env.STOCK_BACKUP_PROTECTION === "password";
test(
  "stock owners replace populated PostgreSQL catalogs and app tables on both installations" +
    (protectedByPassword ? " from a password-protected file" : ""),
  { skip: binaries ? false : "PostgreSQL binaries required", timeout: 120000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "evb-native-"));
    const id = randomUUID(),
      teammate = randomUUID(),
      person = randomUUID(),
      keyID = randomUUID();
    const role = "artifact_" + id.replaceAll("-", "");
    const portable = protectedByPassword
      ? { backupPassword: "Stock owners: public synthetic backup password" }
      : randomBytes(32).toString("base64url");
    // Everything the helper and storage owners write, checked for credentials at the end.
    const processOutput = [];
    const collect = (child) => {
      for (const stream of [child.stdout, child.stderr])
        stream?.on("data", (data) => processOutput.push(data));
    };
    const { createApplicationDatabase } = await import(
      join(
        repo,
        "services/everything/build/persistence/factory/application-database.js",
      )
    );
    const { createArtifactDatabase } = await import(
      join(
        repo,
        "services/artifact/build/persistence/factory/artifact-database.js",
      )
    );
    const { createArtifactDataDatabase } = await import(
      join(
        repo,
        "services/artifact/build/database/factory/artifact-data-database.js",
      )
    );
    const { PostgresArtifactDatabases } = await import(
      join(
        repo,
        "services/artifact/build/database/adapter/postgres-artifact-databases.js",
      )
    );
    const { databaseSecretManifest } = await import(
      join(
        repo,
        "services/artifact/build/deployment/adapter/workload-manifests.js",
      )
    );
    const { SessionCipher } = await import(
      join(repo, "lib/security/build/session/service/session-cipher.js")
    );

    const stores = ["everything", "app-databases", "artifacts", "workspaces"];
    const helper = join(root, "helper");
    for (const [binary, entry] of [
      ["helper", "./src/application/bootstrap"],
      ["workspace-owner", "./src/application/workspaces"],
    ]) {
      const build = spawnSync(
        "go",
        ["build", "-p", "1", "-o", join(root, binary), entry],
        {
          cwd: join(repo, "services/backup"),
          encoding: "utf8",
          timeout: 60000,
        },
      );
      assert.equal(build.status, 0, build.stderr);
    }
    const archive = join(root, "portable.evb");
    try {
      for (const site of ["source", "destination"]) {
        const dir = join(root, site);
        await mkdir(dir, { mode: 0o700 });
        const env = {
          PATH: process.env.PATH,
          LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
          HOME: dir,
          PGHOST: dir,
          PGPORT: "34875",
          PGUSER: "bootstrap",
          PGDATABASE: "postgres",
        };
        const local = randomBytes(32).toString("base64"),
          cipher = new SessionCipher(local),
          pass = randomBytes(24).toString("hex");
        const localHost = site + ".example.invalid";
        const url = (db) =>
          "postgresql://" + db + "@" + localHost + ":" + env.PGPORT + "/" + db;
        function run(cmd, args, extra = {}, input) {
          const r = spawnSync(cmd, args, {
            env: { ...env, ...extra },
            input,
            encoding: "utf8",
            timeout: 30000,
          });
          assert.equal(r.status, 0, "private " + cmd + " failed: " + r.stderr);
          return r.stdout.trim();
        }
        const sql = (name, text, user = "bootstrap", password) =>
          run(
            "psql",
            ["-XAt", "-v", "ON_ERROR_STOP=1", "-d", name, "-c", text],
            { PGUSER: user, ...(password ? { PGPASSWORD: password } : {}) },
          );
        const jobs = join(dir, "jobs");
        const children = [];
        let empty, settings;
        const sources = [];
        let started = false;
        const sockets = join(dir, "owners");
        const call = async (store, verb, input = {}) =>
          new Promise((resolve, reject) => {
            const req = request(
              {
                socketPath: join(sockets, store, "private", "owner.sock"),
                method: "POST",
                path: "/" + verb,
              },
              (res) => {
                let body = "";
                res.on("data", (d) => (body += d));
                res.on("end", () =>
                  resolve({
                    code: res.statusCode,
                    body: body ? JSON.parse(body) : {},
                  }),
                );
              },
            );
            req.once("error", reject);
            req.end(JSON.stringify(input));
          });
        try {
          run("initdb", [
            "-D",
            join(dir, "pg"),
            "--auth-local=trust",
            "--auth-host=reject",
            "--no-locale",
            "-U",
            "bootstrap",
          ]);
          const hba = join(dir, "pg", "pg_hba.conf");
          const old = await readFile(hba, "utf8");
          await writeFile(
            hba,
            "local artifact_data " + role + " scram-sha-256\n" + old,
          );
          run("pg_ctl", [
            "-D",
            join(dir, "pg"),
            "-l",
            join(dir, "pg.log"),
            "-o",
            `-c listen_addresses='' -c max_prepared_transactions=8 -k '${dir}' -p ${env.PGPORT}`,
            "-w",
            "start",
          ]);
          started = true;
          for (const name of ["everything", "artifact"]) {
            sql(
              "postgres",
              "CREATE ROLE " +
                name +
                " LOGIN" +
                (name === "artifact" ? " CREATEROLE" : ""),
            );
            sql("postgres", "CREATE DATABASE " + name + " OWNER " + name);
          }
          sql("postgres", "CREATE DATABASE artifact_data OWNER artifact");
          sql(
            "postgres",
            "REVOKE CONNECT ON DATABASE artifact_data FROM PUBLIC",
          );
          for (const [name, factory] of [
            ["everything", createApplicationDatabase],
            ["artifact", createArtifactDatabase],
          ]) {
            const db = factory({
              databaseUrl: url(name),
              databasePassword: "synthetic",
            });
            db.setOptions({ host: dir });
            await db.initialize();
            sources.push(db);
            await db.runMigrations();
          }
          const [everything, artifacts] = sources;
          const current = site === "source" ? teammate : randomUUID();
          await everything.query(
            "INSERT INTO agents(id,owner_id,name,system_prompt) VALUES ($1,$2,$3,'Test')",
            [current, person, site],
          );
          await everything.query(
            "INSERT INTO keys(id,owner_id,type,name,encrypted_material,value_id) VALUES ($1,$2,'generic','Test',$3,$4)",
            [keyID, person, await cipher.seal(site), randomUUID()],
          );
          await everything.query(
            "INSERT INTO messages(id,agent_id,role,text) VALUES ($1,$2,'user',$3)",
            [randomUUID(), current, site],
          );
          await everything.query(
            "SELECT setval(pg_get_serial_sequence('messages','sequence'),9007199254740993,true)",
          );
          await artifacts.query(
            "INSERT INTO artifacts(id,owner_id,slug,kind,title,description,created_by_id,created_by_name,updated_by_id,updated_by_name) VALUES ($1,$2,'test','dynamic',$3,'', $2,'Test',$2,'Test')",
            [id, person, site],
          );
          const data = createArtifactDataDatabase(
            { databaseUrl: url("artifact"), databasePassword: "synthetic" },
            "artifact_data",
          );
          data.setOptions({ host: dir });
          await data.initialize();
          sources.push(data);
          const bindings = new PostgresArtifactDatabases(data, {
            host: localHost,
            port: Number(env.PGPORT),
            database: "artifact_data",
          });
          if (site === "source") {
            await bindings.ensure(id, pass);
            sql(
              "artifact_data",
              "CREATE TABLE entries (amount bigint PRIMARY KEY, note text, document jsonb)",
              role,
              pass,
            );
            sql(
              "artifact_data",
              "INSERT INTO entries VALUES (9007199254740994,'source','{\"valid\":true}')",
              role,
              pass,
            );
          }
          const { AppDatabases } = await import(
            join(
              repo,
              "services/artifact/build/backup/adapter/app-databases.js",
            )
          );
          const appStore = new AppDatabases(data, artifacts);
          await appStore.inspect();
          if (site === "source") {
            sql(
              "artifact_data",
              "CREATE VIEW summary AS SELECT amount FROM entries",
              role,
              pass,
            );
            await assert.rejects(
              appStore.inspect(),
              /Unsupported app relation/,
            );
            sql("artifact_data", "DROP VIEW summary", role, pass);
          }
          for (const name of ["everything", "artifact"]) {
            const child = spawn(
              process.execPath,
              [
                join(
                  repo,
                  "services",
                  name,
                  "build/backup/bootstrap/offline-catalog.js",
                ),
                "serve",
              ],
              {
                env: {
                  ...env,
                  BACKUP_DATABASE_SOCKET: dir,
                  BACKUP_DATABASE_URL: url(name),
                  BACKUP_DATABASE_PASSWORD: "synthetic",
                  SESSION_ENCRYPTION_KEY: local,
                  BACKUP_OWNERS: sockets,
                  BACKUP_STAGING: jobs,
                },
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
            children.push(child);
            collect(child);
          }
          const volume = join(dir, "workspace");
          await mkdir(join(volume, current), { recursive: true });
          await mkdir(join(volume, "shared"));
          await writeFile(join(volume, current, "notes"), site);
          await writeFile(join(volume, "shared", "shared.txt"), site);
          await mkdir(join(sockets, "workspaces"), { recursive: true });
          const workspaceOwner = spawn(join(root, "workspace-owner"), [], {
            env: {
              ...env,
              BACKUP_WORKSPACE: volume,
              BACKUP_STAGING: jobs,
              BACKUP_OWNERS: sockets,
              BACKUP_WORKSPACE_JOURNAL: join(dir, "moves"),
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          children.push(workspaceOwner);
          collect(workspaceOwner);
          for (const store of stores) {
            let ready = false;
            for (let i = 0; i < 80; i++) {
              try {
                ready = (await call(store, "probe")).code === 200;
              } catch {}
              if (ready) break;
              await delay(50);
            }
            assert.ok(ready, store + " startup");
          }
          empty = await emptyReleaseStores(sockets, jobs);
          const journal = join(dir, "journal"),
            socket = join(dir, "api", "helper.sock");
          async function startHelper() {
            const c = spawn(helper, [], {
              env: {
                BACKUP_STAGING: jobs,
                BACKUP_JOURNAL: journal,
                BACKUP_SOCKET: socket,
                BACKUP_OWNERS: sockets,
              },
              stdio: ["ignore", "pipe", "pipe"],
            });
            children.push(c);
            collect(c);
            for (let i = 0; i < 100; i++) {
              try {
                if (
                  (await stat(socket)).isSocket() &&
                  (await readdir(journal)).length === 0
                ) {
                  const responds = await new Promise((resolve) => {
                    const q = request(
                      {
                        socketPath: socket,
                        path: "/status",
                        method: "POST",
                        headers: { "X-Backup-Session": "a".repeat(64) },
                      },
                      (r) => {
                        r.resume();
                        resolve(r.statusCode === 200);
                      },
                    );
                    q.once("error", () => resolve(false));
                    q.end();
                  });
                  if (responds) return c;
                }
              } catch {}
              await delay(30);
            }
            throw new Error("Stock helper did not recover.");
          }
          let coordinator = await startHelper();
          settings = await settingsRequests(
            socket,
            localHost,
            "operator-" + site,
          );
          if (site === "source") {
            await writeFile(archive, await settings.export(portable), {
              mode: 0o600,
            });
            await writeFile(join(volume, current, "notes"), "later");
            await everything.query("UPDATE agents SET name='later'");
            sql("artifact_data", "UPDATE entries SET note='later'", role, pass);
          }
          const original = sql("everything", "SELECT name FROM agents");
          const file = await readFile(archive);
          t.diagnostic(
            site +
              " received " +
              file.length +
              " bytes, SHA-256 " +
              createHash("sha256").update(file).digest("hex"),
          );
          const reader = everything.createQueryRunner();
          await reader.connect();
          await reader.startTransaction();
          let confirmation;
          try {
            await reader.query(
              "LOCK TABLE public.browser_sessions IN ACCESS SHARE MODE",
            );
            confirmation = await settings.preview(file, portable);
          } finally {
            await reader.rollbackTransaction();
            await reader.release();
          }
          assert.equal(sql("everything", "SELECT name FROM agents"), original);
          const staged = empty.interruptAfterNative("stage");
          await settings.replace(confirmation);
          await staged;
          assert.equal(
            sql("postgres", "SELECT count(*) FROM pg_prepared_xacts"),
            "3",
          );
          const record = JSON.parse(
            await readFile(join(journal, "decision"), "utf8"),
          );
          assert.equal(record.commit, false);
          assert.deepEqual(record.participants, [...stores, "content"]);
          const died = once(coordinator, "exit");
          coordinator.kill("SIGKILL");
          await died;
          coordinator = await startHelper();
          assert.equal(
            sql("postgres", "SELECT count(*) FROM pg_prepared_xacts"),
            "0",
          );
          assert.equal(sql("everything", "SELECT name FROM agents"), original);
          assert.equal(
            await readFile(join(volume, current, "notes"), "utf8"),
            site === "source" ? "later" : site,
          );
          if (site === "source")
            assert.equal(
              sql("artifact_data", "SELECT note FROM entries", role, pass),
              "later",
            );
          else
            assert.equal(
              sql(
                "artifact_data",
                "SELECT count(*) FROM pg_roles WHERE rolname='" + role + "'",
              ),
              "0",
            );
          confirmation = await settings.preview(file, portable);
          await everything.query(
            "UPDATE agents SET name='changed after review'",
          );
          await settings.replace(confirmation);
          const rejected = await settings.wait("failed");
          assert.equal(rejected.reason, "activation");
          assert.equal(
            sql("everything", "SELECT name FROM agents"),
            "changed after review",
          );
          await settings.cancel();
          confirmation = await settings.preview(file, portable);
          if (site === "destination") {
            const committing = empty.interruptAfterNative("commit");
            await settings.replace(confirmation);
            await committing;
            const decision = JSON.parse(
              await readFile(join(journal, "decision"), "utf8"),
            );
            assert.equal(decision.commit, true);
            assert.equal(Object.keys(decision.votes).length, 3);
            const stopped = once(coordinator, "exit");
            coordinator.kill("SIGKILL");
            await stopped;
            await startHelper();
            await settings.wait("idle");
          } else {
            await settings.replace(confirmation);
            await settings.wait("restored");
          }
          assert.equal(
            sql(
              "everything",
              "SELECT name FROM agents WHERE id='" + teammate + "'",
            ),
            "source",
          );
          assert.equal(
            sql(
              "everything",
              "SELECT nextval(pg_get_serial_sequence('messages','sequence'))",
            ),
            "9007199254740994",
          );
          assert.equal(
            await cipher.open(
              sql("everything", "SELECT encrypted_material FROM keys"),
            ),
            "source",
          );
          assert.equal(
            sql("artifact", "SELECT title FROM artifacts"),
            "source",
          );
          assert.equal(
            await readFile(join(volume, teammate, "notes"), "utf8"),
            "source",
          );
          assert.equal(
            await readFile(join(volume, "shared", "shared.txt"), "utf8"),
            "source",
          );
          // The production reconciler provisions the destination role/connection and Secret. A
          // restored, previously absent role starts NOLOGIN until this local step completes.
          if (site === "destination")
            assert.equal(
              sql(
                "artifact_data",
                "SELECT rolcanlogin FROM pg_roles WHERE rolname='" + role + "'",
              ),
              "f",
            );
          const conn = await bindings.ensure(id, pass);
          const secret = databaseSecretManifest(id, conn, {
            namespace: site + "-apps",
          });
          assert.equal(secret.metadata.namespace, site + "-apps");
          assert.equal(
            Buffer.from(secret.data.PGHOST, "base64").toString(),
            localHost,
          );
          const password = Buffer.from(
            secret.data.PGPASSWORD,
            "base64",
          ).toString();
          assert.equal(
            sql("artifact_data", "SELECT current_schema()", role, password),
            role,
          );
          assert.equal(
            sql(
              "artifact_data",
              "SELECT conname FROM pg_constraint WHERE conrelid='entries'::regclass AND contype='p'",
              role,
              password,
            ),
            "entries_pkey",
          );
          assert.equal(
            sql(
              "artifact_data",
              "SELECT amount||':'||note FROM entries",
              role,
              password,
            ),
            "9007199254740994:source",
          );
          assert.equal(
            sql(
              "artifact_data",
              "SELECT tableowner FROM pg_tables WHERE schemaname='" +
                role +
                "' AND tablename='entries'",
            ),
            role,
          );
        } finally {
          for (const child of children) {
            if (child.exitCode === null && child.signalCode === null) {
              const exited = once(child, "exit");
              child.kill();
              await exited;
            }
          }
          await settings?.close();
          await empty?.close();
          for (const db of sources.reverse()) await db.destroy();
          if (started)
            run("pg_ctl", [
              "-D",
              join(dir, "pg"),
              "-m",
              "immediate",
              "-w",
              "stop",
            ]);
        }
      }
      // The real helper and every owner ran both installations; none wrote the credential.
      const logged = Buffer.concat(processOutput).toString("utf8");
      const credential = protectedByPassword
        ? portable.backupPassword
        : portable;
      assert.ok(
        !logged.includes(credential),
        "a backup credential reached helper or owner output",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
