// Real Settings routes, coordinator, encrypted archive, writer hold and Fleet owners. The other
// ten stores vote with inert empty directories. Only synthetic data and Unix sockets are used.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { FleetControl } from "../../../../../services/everything/build/backup/adapter/fleet-control.js";
import { FleetOwner } from "../../../../../services/everything/build/backup/adapter/fleet-owner.js";
import { WorkspaceWriterGate } from "../../../../../services/everything/build/backup/adapter/workspace-writers.js";
import { fleetDefinitions } from "../fixture/fleet-definitions.mjs";
import { fleetFolder } from "../fixture/fleet-files.mjs";
import { settingsRequests } from "../fixture/settings-requests.mjs";

const repo = fileURLToPath(new URL("../../../../../", import.meta.url));
const { serveCatalogOwner } = createRequire(
  join(repo, "services/everything/package.json"),
)("@everything/persistence/backup-owner");
const store = "fleet-definitions";
const empty = [
  "everything",
  "artifacts",
  "app-databases",
  "credentials",
  "realm",
  "workspaces",
  "content",
  "app-disks",
  "images",
  "telemetry",
];

// ===========================================
// One isolated installation
// ===========================================

async function withSite(base, site, legacy, run, fault) {
  const root = join(base, site);
  const sockets = join(root, "o"),
    jobs = join(root, "j"),
    journal = join(root, "d");
  const socket = join(root, "p/h.sock");
  const servers = [];
  let child, settings, fleet, rpc;
  try {
    const openWriters = () =>
      new WorkspaceWriterGate(
        {
          inventory: async () => [],
          pods: async () => 0,
          scale: async () => {},
        },
        {
          park: async () => {},
          unpark: () => {},
          beforeResume: async () => fleet.probe(),
        },
        join(root, "hold"),
      );
    const runtimePath = join(sockets, "runtime/private/owner.sock");
    let writers = openWriters();
    await writers.load();
    servers.push(await writers.serve(runtimePath));
    if (legacy) rpc = await fleetDefinitions(root, site);
    fleet = await fleetFolder(root, site, writers, rpc?.service);
    const control = new FleetControl(fleet.controlPath);
    const owner = new FleetOwner(control, join(root, "legacy"));
    let lostReply = false;
    for (const name of [...empty, store]) {
      const transfer =
        name === store
          ? {
              inspect: (id) => owner.inspect(id),
              async capture(dir, id) {
                if (legacy) {
                  await mkdir(dir, { mode: 0o700 });
                  await writeFile(
                    join(dir, "definitions.json"),
                    JSON.stringify(rpc.snapshot),
                  );
                } else {
                  await owner.capture(dir, id);
                  if (fault === "forged") {
                    // A valid authenticated envelope can still contain a prohibited Fleet member.
                    await mkdir(join(dir, ".fleet", "bin"));
                    await writeFile(
                      join(dir, ".fleet", "bin", "fleet"),
                      "untrusted",
                    );
                  }
                }
              },
              async stage(dir, decision) {
                if ("id" in decision) {
                  const vote = JSON.parse(
                    await readFile(join(journal, "decision"), "utf8"),
                  );
                  assert.equal(vote.participants.length, 11);
                  assert.equal(vote.participants.at(-1), store);
                  assert.equal(vote.commit, false);
                }
                const result = await owner.stage(dir, decision);
                if ("id" in decision && fault === "staged")
                  throw new Error("Lost the reply after the candidate synced.");
                return result;
              },
              async resolve(id, commit) {
                if (commit && fault === "restart" && !lostReply) {
                  // Kill only our disposable coordinator at its durable commit boundary.
                  lostReply = true;
                  child.kill("SIGKILL");
                  return;
                }
                await owner.resolve(id, commit);
                if (commit && !lostReply) {
                  lostReply = true;
                  throw new Error("Simulated loss of commit acknowledgement.");
                }
              },
            }
          : {
              inspect: async () => ({
                totals: { directories: 1, files: 0, bytes: 0 },
                revision: "0".repeat(64),
              }),
              capture: (dir) => mkdir(dir, { mode: 0o700 }),
              stage: async () => "1",
              resolve: async () => {},
            };
      servers.push(
        await serveCatalogOwner(
          {
            store: name,
            probe: async () => {
              if (name === store) await control.probe();
            },
            catalog: () => transfer,
          },
          sockets,
          jobs,
        ),
      );
    }
    const launch = () =>
      spawn(join(base, "helper"), [], {
        env: {
          BACKUP_SOCKET: socket,
          BACKUP_OWNERS: sockets,
          BACKUP_JOURNAL: journal,
          BACKUP_STAGING: jobs,
        },
        stdio: ["ignore", "ignore", "inherit"],
      });
    child = launch();
    for (let i = 0; i < 100 && !(await stat(socket).catch(() => false)); i++)
      await delay(20);
    assert.ok((await stat(socket)).isSocket());
    settings = await settingsRequests(
      socket,
      site + ".invalid",
      "fixture-" + site,
    );
    assert.equal((await settings.status()).phase, "idle");
    assert.deepEqual(fleet.events, ["start"]);
    async function recover() {
      for (let i = 0; i < 300 && !child.signalCode; i++) await delay(20);
      assert.equal(child.signalCode, "SIGKILL");
      assert.equal(
        JSON.parse(await readFile(join(journal, "decision"), "utf8")).commit,
        true,
      );
      await new Promise((resolve) => servers[0].close(resolve));
      writers = openWriters();
      await writers.load();
      assert.equal(writers.held, true);
      await fleet.restartHeld(writers);
      servers[0] = await writers.serve(runtimePath);
      assert.deepEqual(fleet.events, ["start", "stop"]);
      child = launch();
      // The new coordinator recovers the decision before opening its Settings socket.
      for (let i = 0; i < 300; i++) {
        assert.equal(child.exitCode, null);
        if (
          !(await readdir(journal)).length &&
          (await readdir(jobs)).length === 1
        )
          break;
        await delay(20);
      }
      assert.equal((await settings.status()).phase, "idle");
    }
    await run(settings, fleet, rpc, recover);
    assert.equal(writers.held, false);
    assert.deepEqual(await readdir(journal), []);
    assert.deepEqual(await readdir(jobs), ["backup.lock"]);
    assert.deepEqual(await readdir(fleet.home.directory), [".fleet"]);
    if (site === "destination") assert.equal(lostReply, true);
  } finally {
    await settings?.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      const done = once(child, "exit");
      child.kill();
      await done;
    }
    for (const s of servers) await new Promise((resolve) => s.close(resolve));
    await fleet?.close();
    await rpc?.close();
    await rm(root, { recursive: true, force: true });
  }
}

// ===========================================
// Cross-install portability and compatibility
// ===========================================

test(
  "Settings backs up Fleet files offline, reviews without stopping, recovers a lost decision reply and imports old definitions",
  { timeout: 120000 },
  async () => {
    const base = await mkdtemp(join(tmpdir(), "b-"));
    try {
      const build = spawnSync(
        "go",
        [
          "build",
          "-p",
          "2",
          "-o",
          join(base, "helper"),
          "./src/application/bootstrap",
        ],
        {
          cwd: join(repo, "services/backup"),
          timeout: 90000,
          encoding: "utf8",
        },
      );
      assert.equal(build.status, 0, build.stderr);
      for (const legacy of [false, true]) {
        const credential = legacy
          ? Buffer.alloc(32, 42).toString("base64url")
          : { backupPassword: "fixture password for files" };
        let archive;
        await withSite(base, "source", legacy, async (settings, fleet) => {
          archive = await settings.export(credential);
          assert.equal(archive[7], legacy ? 1 : 2);
          assert.ok(!archive.includes("local-source"));
          if (!legacy)
            assert.deepEqual(fleet.events, ["start", "stop", "start"]);
        });
        await assert.rejects(stat(join(base, "source")), { code: "ENOENT" });
        if (!legacy) {
          await withSite(
            base,
            "abort",
            false,
            async (settings, fleet) => {
              const path = join(fleet.home.state, "state.json");
              const original = await readFile(path);
              const token = await settings.preview(archive, credential);
              await settings.replace(token);
              const failure = await settings.wait("failed");
              assert.equal(failure.store, store);
              assert.deepEqual(fleet.events, ["start", "stop", "start"]);
              assert.deepEqual(await readFile(path), original);
              await settings.cancel();
            },
            "staged",
          );
          await withSite(
            base,
            "recover",
            false,
            async (settings, fleet, _rpc, recover) => {
              const token = await settings.preview(archive, credential);
              await settings.replace(token);
              await recover();
              await fleet.verify();
              assert.deepEqual(fleet.events, ["start", "stop", "start"]);
            },
            "restart",
          );
        }
        await withSite(
          base,
          "destination",
          legacy,
          async (settings, fleet, rpc) => {
            if (!legacy) {
              const stale = await settings.preview(archive, credential);
              await fleet.edit();
              await settings.replace(stale);
              await settings.wait("failed");
              await settings.cancel();
            }
            const token = await settings.preview(archive, credential);
            assert.deepEqual(fleet.events, ["start"]);
            const status = await settings.status();
            assert.equal(status.inventory.stores[store].files, legacy ? 1 : 3);
            assert.equal(status.review.revision, undefined);
            if (legacy) rpc.conflictOnce(async () => {});
            await settings.replace(token);
            await settings.wait("restored");
            if (legacy) {
              assert.equal(rpc.conflicts(), 1);
              assert.equal(rpc.config.theme.name, "Gruvbox Dark");
              assert.equal(
                rpc.state.fleets.team.settings.agents[0].kubeCluster,
                rpc.cluster.id,
              );
              assert.deepEqual(rpc.state.fleets.team.instances, [
                { name: "private-worker-destination" },
              ]);
              assert.deepEqual(fleet.events, ["start"]);
            } else {
              await fleet.verify();
              assert.deepEqual(fleet.events, ["start", "stop", "start"]);
            }
            await settings.cancel();
          },
        );
      }
      const key = Buffer.alloc(32, 5).toString("base64url");
      let forged;
      await withSite(
        base,
        "forged",
        false,
        async (settings) => {
          forged = await settings.export(key);
        },
        "forged",
      );
      await withSite(base, "reject", false, async (settings, fleet) => {
        await assert.rejects(
          settings.preview(forged, key),
          /unexpected failed storage fleet-definitions/,
        );
        assert.deepEqual(fleet.events, ["start"]);
        await assert.rejects(stat(fleet.home.executable), { code: "ENOENT" });
        assert.equal(
          await readFile(fleet.home.mcpToken, "utf8"),
          "local-reject",
        );
        await settings.cancel();
      });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  },
);
