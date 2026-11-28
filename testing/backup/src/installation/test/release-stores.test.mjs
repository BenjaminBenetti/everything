// Run directly with the workspace tsx loader after building Everything/artifact and their libraries.
// The same human download drives both replacements with independent installation keys and volumes.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { settingsRequests } from "../fixture/settings-requests.mjs";
import { nativeRealm } from "../fixture/native-realm.mjs";
import { fleetDefinitions } from "../fixture/fleet-definitions.mjs";
import { absentStores } from "../fixture/absent-stores.mjs";
import { appVolumes } from "../fixture/release-apps.mjs";
import { secretSite } from "../../../../../services/artifact/src/backup/test/secret-api-fixture.ts";
import { createApplicationDatabase } from "../../../../../services/everything/build/persistence/factory/application-database.js";
import { createArtifactDatabase } from "../../../../../services/artifact/build/persistence/factory/artifact-database.js";
import { FileContentStore } from "../../../../../services/artifact/build/content/service/file-content-store.js";
import {
  newAppApiKey,
  appApiKeyHash,
  matchesAppApiKey,
} from "../../../../../services/artifact/build/capability/model/app-api-key.js";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
const repo = fileURLToPath(new URL("../../../../../", import.meta.url));
const digest = (data) => createHash("sha256").update(data).digest("hex");
function run(tool, args, options = {}) {
  const result = spawnSync(tool, args, {
    encoding: "utf8",
    timeout: 60000,
    ...options,
  });
  assert.equal(
    result.status,
    0,
    "private " +
      tool +
      " failed (" +
      (result.error?.code ?? result.status) +
      "): " +
      String(result.stderr ?? "").slice(-700),
  );
  return result.stdout.trim();
}
async function waitFor(file) {
  for (let i = 0; i < 300; i++) {
    if (await stat(file).catch(() => false)) return;
    await delay(25);
  }
  throw new Error("fixture endpoint did not become ready");
}
async function seedRegistry(dir, app, assetBinary) {
  const p = join(dir, "image-source");
  await mkdir(p);
  const blob = async (raw) => {
    const bytes = Buffer.from(raw),
      h = digest(bytes),
      name = join(p, "blobs", "sha256", h.slice(0, 2), h, "data");
    await mkdir(dirname(name), { recursive: true });
    await writeFile(name, bytes);
    return { digest: "sha256:" + h, size: bytes.length };
  };
  const config = await blob('{"architecture":"amd64","os":"linux"}'),
    images = [];
  for (const text of [
    "old runnable fixture image",
    "current runnable fixture image",
  ]) {
    const layer = await blob(text);
    const manifest = await blob(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config,
        layers: [layer],
      }),
    );
    images.push({
      ArtifactID: app,
      Build: images.length + 1,
      Digest: manifest.digest,
    });
  }
  run(assetBinary, ["stage-images"], {
    input: JSON.stringify({ source: p, stage: join(dir, "images"), images }),
  });
  return images;
}
test(
  "one Settings file restores populated stock catalogs, workspaces, hosted app bytes, images, disks and app credentials",
  { timeout: 300000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "evb-release-")),
      person = randomUUID(),
      app = randomUUID(),
      staticApp = randomUUID(),
      mate = randomUUID(),
      grant = randomUUID(),
      valueId = randomUUID(),
      webhook = newAppApiKey(),
      key = randomBytes(32).toString("base64url"),
      txFixture = randomBytes(32).toString("hex");
    let file, refs, sourcePassword;
    const payload = Buffer.from("published stylesheet with its original bytes"),
      h = digest(payload),
      oldLayer = digest("old runnable fixture image");
    try {
      for (const [name, target] of [
        [
          "driver",
          join(
            repo,
            "testing/backup/src/installation/fixture/release-worker.go",
          ),
        ],
        ["workspace", "./src/application/workspaces"],
        ["assets", "./src/application/assets"],
      ])
        run("go", ["build", "-p", "1", "-o", join(root, name), target], {
          cwd: join(repo, "services/backup"),
        });
      for (const site of ["source", "destination"]) {
        const dir = join(root, site);
        await mkdir(dir);
        const env = {
          PATH: process.env.PATH,
          LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
          HOME: dir,
          PGHOST: dir,
          PGPORT: "34876",
          PGUSER: "bootstrap",
          PGDATABASE: "postgres",
        };
        const pg = (tool, args) => run(tool, args, { env });
        const pgData = join(dir, "pg");
        const databaseUrl = (name) =>
          "postgresql://" + name + "@" + site + ".invalid:34876/" + name;
        const children = [],
          dbs = [];
        let pgOnline = false,
          realm,
          fleet,
          empty,
          settings,
          sec,
          volumes;
        const local = randomBytes(32).toString("base64");
        const start = (bin, args, extra) => {
          const child = spawn(bin, args, {
            env: { ...env, ...extra },
            stdio: ["ignore", "ignore", "pipe"],
          });
          child.stderr.resume();
          children.push(child);
          return child;
        };
        try {
          pg("initdb", [
            "-D",
            pgData,
            "--auth-local=trust",
            "--auth-host=reject",
            "--no-locale",
            "-U",
            "bootstrap",
          ]);
          pg("pg_ctl", [
            "-D",
            pgData,
            "-l",
            join(dir, "pg.log"),
            "-o",
            "-c listen_addresses='' -c max_prepared_transactions=8 -k '" +
              dir +
              "' -p 34876",
            "-w",
            "start",
          ]);
          pgOnline = true;
          const sql = (cmd) =>
            pg("psql", ["-XAt", "-v", "ON_ERROR_STOP=1", "-c", cmd]);
          for (const name of ["everything", "artifact"]) {
            sql(
              "CREATE ROLE " +
                name +
                " LOGIN" +
                (name === "artifact" ? " CREATEROLE" : ""),
            );
            sql("CREATE DATABASE " + name + " OWNER " + name);
          }
          sql("CREATE DATABASE artifact_data OWNER artifact");
          sql("REVOKE CONNECT ON DATABASE artifact_data FROM PUBLIC");
          for (const [name, factory] of [
            ["everything", createApplicationDatabase],
            ["artifact", createArtifactDatabase],
          ]) {
            const db = factory({
              databaseUrl: databaseUrl(name),
              databasePassword: "fixture",
            });
            db.setOptions({ host: dir });
            await db.initialize();
            await db.runMigrations();
            dbs.push(db);
          }
          const [everything, artifacts] = dbs;
          const original = site === "source";
          await everything.query(
            "INSERT INTO agents(id,owner_id,name,system_prompt) VALUES($1,$2,$3,'test')",
            [mate, person, site],
          );
          for (const [id, kind] of [
            [app, "dynamic"],
            [staticApp, "static"],
          ])
            await artifacts.query(
              "INSERT INTO artifacts(id,owner_id,slug,kind,title,description,created_by_id,created_by_name,updated_by_id,updated_by_name) VALUES($1,$2,$3,$3,$4,'',$2,'Fixture',$2,'Fixture')",
              [id, person, kind, site],
            );
          const role = "artifact_" + app.replaceAll("-", "");
          const appSql = (text) =>
            pg("psql", [
              "-XAt",
              "-v",
              "ON_ERROR_STOP=1",
              "-d",
              "artifact_data",
              "-c",
              text,
            ]);
          appSql(
            "CREATE ROLE " +
              role +
              " NOLOGIN CONNECTION LIMIT 20; GRANT " +
              role +
              " TO artifact WITH ADMIN OPTION; CREATE SCHEMA " +
              role +
              " AUTHORIZATION " +
              role,
          );
          const notes = role + ".notes",
            seq = role + ".notes_id_seq";
          appSql(
            "SET ROLE " +
              role +
              "; CREATE TABLE " +
              notes +
              " (id bigserial PRIMARY KEY, rank bigint GENERATED ALWAYS AS IDENTITY, title text NOT NULL DEFAULT 'team''s note', active boolean DEFAULT true, created timestamptz DEFAULT now(), CONSTRAINT notes_rank_unique UNIQUE(rank)); CREATE INDEX notes_title_idx ON " +
              notes +
              " (title); INSERT INTO " +
              notes +
              " DEFAULT VALUES; SELECT setval('" +
              seq +
              "'," +
              (original ? "890" : "300") +
              ",true);",
          );
          for (const p of [
            "jobs",
            "owners",
            "decisions",
            "scratch",
            "content",
            "workspace",
            "workspace/shared",
            "workspace/" + mate,
            "workspace-journal",
          ])
            await mkdir(join(dir, p), { recursive: true, mode: 0o700 });
          await writeFile(join(dir, "workspace", mate, "note"), site);
          const content = new FileContentStore(join(dir, "content"));
          const siteBody = original ? payload : Buffer.from("prior target");
          await content.write(
            digest(siteBody),
            Readable.from([siteBody]),
            4096,
          );
          sec = await secretSite("apps-" + site);
          const hook = { kind: "webhook", app },
            credential = { kind: "grant", app, credential: grant, version: 2 };
          const localHook = original ? webhook : newAppApiKey();
          await sec.native.replace(hook, null, {
            value: localHook,
            valueId: null,
          });
          await sec.native.replace(credential, null, {
            value: original ? "fixture granted bytes" : "target grant",
            valueId,
          });
          await artifacts.query(
            "INSERT INTO app_api_keys(id,owner_id,artifact_id,key_hash) VALUES ($1,$2,$3,$4)",
            [randomUUID(), person, app, appApiKeyHash(localHook)],
          );
          await artifacts.query(
            "INSERT INTO credential_records(id,version,value_id) VALUES($1,2,$2)",
            [grant, valueId],
          );
          await artifacts.query(
            "INSERT INTO app_credential_bindings(id,owner_id,artifact_id,credential_id,env,version,value_id) VALUES($1,$2,$3,$4,'API_TOKEN',2,$5)",
            [randomUUID(), person, app, grant, valueId],
          );
          if (original) {
            refs = await seedRegistry(dir, app, join(root, "assets"));
            const files = JSON.stringify([
              { path: "style.css", sha256: h, size: payload.length },
            ]);
            await artifacts.query(
              "INSERT INTO artifact_revisions(id,owner_id,artifact_id,number,author_id,author_name,files,file_count,total_size) VALUES ($1,$2,$3,1,$2,'Fixture',$4,1,$5)",
              [randomUUID(), person, staticApp, files, payload.length],
            );
            for (const i of refs)
              await artifacts.query(
                "INSERT INTO artifact_builds(id,owner_id,artifact_id,number,author_id,author_name,status,dockerfile,build_args,files,file_count,total_size,image_digest,source_token_hash) VALUES($1,$2,$3,$4,$2,'Fixture','succeeded','FROM scratch','{}',$5,1,$6,$7,$8)",
                [
                  randomUUID(),
                  person,
                  app,
                  i.Build,
                  files,
                  payload.length,
                  i.Digest,
                  "0".repeat(64),
                ],
              );
            await artifacts.query(
              "INSERT INTO artifact_deployments(id,owner_id,artifact_id,release,author_id,author_name,build,image_digest,port,env,database,disk_gi,capabilities) VALUES($1,$2,$3,1,$2,'Fixture',2,$4,8080,'{}',false,1,'[\"api-key\"]')",
              [randomUUID(), person, app, refs[1].Digest],
            );
            await artifacts.query(
              "UPDATE artifacts SET live_deployment=1,running=true,disk_gi=1 WHERE id=$1",
              [app],
            );
          } else await mkdir(join(dir, "images"));
          const sentinel = join(
            dir,
            "images/docker/registry/v2/repositories/fleet/fixture/sentinel",
          );
          await mkdir(dirname(sentinel), { recursive: true });
          await writeFile(sentinel, site);
          volumes = await appVolumes(
            dir,
            join(root, "driver"),
            app,
            person,
            artifacts,
            site + " disk",
          );
          const sockets = join(dir, "owners"),
            jobs = join(dir, "jobs");
          realm = await nativeRealm(dir, site, person, app);
          if (original) sourcePassword = realm.password;
          fleet = await fleetDefinitions(dir, site);
          empty = await absentStores(dir);
          for (const store of [
            "everything",
            "artifacts",
            "app-databases",
            "workspaces",
            "credentials",
            "fleet-definitions",
            "realm",
          ])
            await mkdir(join(sockets, store), { recursive: true });
          for (const name of ["everything", "artifact"])
            start(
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
                BACKUP_DATABASE_SOCKET: dir,
                BACKUP_DATABASE_URL: databaseUrl(name),
                BACKUP_DATABASE_PASSWORD: "fixture",
                SESSION_ENCRYPTION_KEY: local,
                BACKUP_OWNERS: sockets,
                BACKUP_STAGING: jobs,
                ...(name === "artifact"
                  ? {
                      BACKUP_SECRET_PEER: sec.origin,
                      BACKUP_CREDENTIAL_TOKEN: sec.token,
                      BACKUP_CREDENTIAL_KEY: sec.keyHex,
                      BACKUP_CREDENTIAL_JOURNAL: join(
                        dir,
                        "credential-journal",
                      ),
                    }
                  : {
                      BACKUP_REALM_URL: realm.endpoint,
                      BACKUP_REALM_TOKEN: realm.token,
                      BACKUP_REALM_JOURNAL: join(dir, "realm-journal"),
                      BACKUP_FLEET_CONTROL: fleet.controlPath,
                      BACKUP_FLEET_JOURNAL: join(dir, "fleet-journal"),
                    }),
              },
            );
          start(join(root, "workspace"), [], {
            BACKUP_WORKSPACE: join(dir, "workspace"),
            BACKUP_STAGING: jobs,
            BACKUP_WORKSPACE_JOURNAL: join(dir, "workspace-journal"),
            BACKUP_OWNERS: sockets,
          });
          for (const store of [
            "everything",
            "artifacts",
            "app-databases",
            "workspaces",
            "credentials",
            "fleet-definitions",
            "realm",
          ])
            await waitFor(join(sockets, store, "private", "owner.sock"));
          start(
            join(root, "driver"),
            ["helper", dir, volumes.url, volumes.reader],
            { FIXTURE_ASSET_TOKEN: txFixture, FIXTURE_DISK_TOKEN: volumes.key },
          );
          await waitFor(join(dir, "helper.sock"));
          settings = await settingsRequests(
            join(dir, "helper.sock"),
            site + ".invalid",
            person,
          );
          if (original) {
            file = await settings.export(key);
            appSql(
              "SELECT setval('" + seq + "',1200,true); DELETE FROM " + notes,
            );
            fleet.config.theme.name = "After export";
            fleet.state.fleets.team.settings.triggers[0].prompt = "changed";
            assert.ok(!file.includes(webhook) && !file.includes(payload));
            await writeFile(join(volumes.active(), "user.txt"), "after export");
            await writeFile(
              join(dir, "workspace", mate, "note"),
              "after export",
            );
            const later = newAppApiKey(),
              current = await sec.native.read(hook);
            await sec.native.replace(hook, current, {
              value: later,
              valueId: null,
            });
            await artifacts.query(
              "UPDATE app_api_keys SET key_hash=$1 WHERE artifact_id=$2",
              [appApiKeyHash(later), app],
            );
          }
          const approval = await settings.preview(file, key);
          await settings.replace(approval);
          await settings.wait("restored");
          settings.close();
          settings = undefined;
          assert.deepEqual(await buffer(await content.open(h)), payload);
          assert.equal(
            await readFile(join(volumes.active(), "user.txt"), "utf8"),
            "source disk",
          );
          assert.equal(
            await readFile(join(dir, "workspace", mate, "note"), "utf8"),
            "source",
          );
          assert.equal(
            appSql("SELECT title FROM " + notes + " WHERE id=1"),
            "team's note",
          );
          assert.equal(appSql("SELECT nextval('" + seq + "')"), "891");
          assert.equal(
            appSql(
              "SELECT indexname FROM pg_indexes WHERE schemaname='" +
                role +
                "' AND indexname='notes_title_idx'",
            ),
            "notes_title_idx",
          );
          assert.equal(
            appSql(
              "INSERT INTO " +
                notes +
                " DEFAULT VALUES RETURNING rank,title,active,created IS NOT NULL",
            ).split("\n")[0],
            "2|team's note|t|t",
          );
          const [record] = await artifacts.query(
            "SELECT key_hash FROM app_api_keys WHERE artifact_id=$1 AND owner_id=$2",
            [app, person],
          );
          assert.equal((await realm.login(sourcePassword)).sub, person);
          assert.equal((await realm.operator()).sub, realm.extra);
          const claims = await realm.appLogin();
          assert.equal(claims.everything_app_owner, person);
          assert.equal(claims.everything_app_id, app);
          assert.ok([claims.aud].flat().includes("everything-api"));
          assert.equal(fleet.config.theme.name, "Gruvbox Dark");
          assert.equal(
            fleet.config.remoteMcp.gatewayUrl,
            "http://" + site + ".invalid",
          );
          assert.deepEqual(fleet.state.fleets.team.instances, [
            { name: "private-worker-" + site },
          ]);
          assert.equal(
            fleet.state.fleets.team.settings.agents[0].kubeCluster,
            fleet.cluster.id,
          );
          assert.equal(
            fleet.state.fleets.team.settings.triggers[0].prompt,
            "source",
          );
          const restored = await sec.native.read(hook);
          assert.equal(restored.value, webhook);
          assert.equal(matchesAppApiKey(restored.value, record.key_hash), true);
          assert.equal(
            (await sec.native.read(credential)).value,
            "fixture granted bytes",
          );
          assert.equal(await readFile(sentinel, "utf8"), site);
          const verified = join(dir, "verified-images");
          run(join(root, "assets"), ["capture-images"], {
            input: JSON.stringify({
              source: join(dir, "images"),
              stage: verified,
              images: refs,
            }),
          });
          assert.equal(
            await readFile(
              join(
                verified,
                "blobs/sha256",
                oldLayer.slice(0, 2),
                oldLayer,
                "data",
              ),
              "utf8",
            ),
            "old runnable fixture image",
          );
          t.diagnostic(
            site +
              " restored " +
              file.length +
              " bytes, SHA-256 " +
              digest(file),
          );
        } catch (error) {
          if (pgOnline) {
            const log = await readFile(join(dir, "pg.log"), "utf8");
            const errors = log
              .split("\n")
              .filter((line) => line.includes("ERROR:"))
              .slice(-4);
            for (const line of errors)
              t.diagnostic(
                line.replace(/artifact_[0-9a-f]{32}/g, "fixture_schema"),
              );
          }
          throw error;
        } finally {
          if (settings) await settings.close();
          for (const c of children.reverse()) {
            if (c.exitCode === null && c.signalCode === null) {
              const exited = once(c, "exit");
              c.kill();
              await exited;
            }
          }
          if (empty) await empty();
          await fleet?.close();
          await realm?.close();
          await volumes?.close();
          await sec?.close();
          for (const db of dbs.reverse()) await db.destroy();
          if (pgOnline)
            pg("pg_ctl", ["-D", pgData, "-m", "fast", "-w", "stop"]);
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
