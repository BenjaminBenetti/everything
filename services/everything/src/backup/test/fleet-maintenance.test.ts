import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fleetHome } from "../../fleet/model/fleet-home.js";
import { FleetDaemon } from "../../fleet/service/fleet-daemon.js";
import { FleetHost } from "../../fleet/service/fleet-host.js";
import { fleetFiles, receiveFleet } from "../adapter/fleet-files.js";
import { FleetMaintenance } from "../adapter/fleet-maintenance.js";

const id = "b".repeat(32);

// ===========================================
// An actual supervised child with delayed exit and no external environment
// ===========================================

const server = String.raw`
const fs = require("node:fs");
const log = text => fs.appendFileSync(process.env.LOG, text + "\n");
const current = fs.readFileSync(process.env.HOME + "/.fleet/state.json", "utf8");
const listener = require("node:net").createServer();
listener.listen(process.env.SOCKET, () => log("start " + current));
process.once("SIGTERM", () => {
  log("stop");
  setTimeout(() => listener.close(() => {
    log("exit");
    process.exit(0);
  }), 120);
});
`;

/** The fixture takes the native server lock, just as the pinned server does. */
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "fd-"));
  const home = fleetHome(join(root, "home"));
  await mkdir(home.state, { recursive: true });
  await writeFile(join(home.state, "state.json"), "old");
  const script = join(root, "server.cjs"),
    executable = join(root, "child"),
    log = join(root, "log");
  await writeFile(log, "");
  await writeFile(script, server);
  await writeFile(
    executable,
    '#!/bin/sh\nexec 9>"$HOME/.fleet/server.lock"\n/usr/bin/flock -n 9 || exit 75\nexec "$NODE" "$SCRIPT"\n',
    { mode: 0o700 },
  );
  const idle = async () => {};
  const errors: unknown[] = [];
  const create = () =>
    new FleetHost(
      { install: idle },
      { apply: idle },
      new FleetDaemon(
        executable,
        {
          HOME: home.directory,
          NODE: process.execPath,
          SCRIPT: script,
          SOCKET: home.socket,
          LOG: log,
        },
        home.socket,
        (e) => errors.push(e),
      ),
      { apply: idle },
      { find: async () => ({ url: "http://127.0.0.1/", token: "fixture" }) },
      (e) => errors.push(e),
    );
  const host = new FleetMaintenance(home, create);
  t.after(async () => {
    await host.close();
    await rm(root, { recursive: true, force: true });
  });
  const events = async () =>
    (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
  const wait = async (count: number) => {
    const deadline = Date.now() + 5000;
    while ((await events()).length < count && Date.now() < deadline)
      await delay(20);
    assert.deepEqual(errors, []);
    assert.equal((await events()).length, count);
  };
  const copy = async () => {
    for (const name of ["spawn.lock", "server.lock"]) {
      const competitor = spawnSync(
        "/usr/bin/flock",
        ["-n", join(home.state, name), "/bin/true"],
        { env: {} },
      );
      assert.equal(competitor.status, 1, name);
    }
    await appendFile(log, "copy\n");
  };
  await host.open();
  await wait(1);
  return { host, home, events, copy, root, wait };
}

// ===========================================
// Transfer ordering
// ===========================================

test("waits for exit, fences native competitors, copies, then starts on the installed generation", async (t) => {
  const { host, home, root, copy, events, wait } = await fixture(t);
  host.probe();
  await host.inspect(id);
  host.probe();
  assert.deepEqual(await events(), ["start old"]);
  const tree = join(root, "tree");
  await host.capture(async (files) => {
    await copy();
    await receiveFleet(files, tree);
  });
  await wait(5);
  assert.deepEqual(await events(), [
    "start old",
    "stop",
    "exit",
    "copy",
    "start old",
  ]);
  await writeFile(join(tree, "state.json"), "new");
  await host.inspect(id);
  await host.stage(
    id,
    (async function* () {
      await copy();
      yield* fleetFiles(tree, false);
    })(),
  );
  assert.equal(await readFile(join(home.state, "state.json"), "utf8"), "old");
  assert.deepEqual((await events()).slice(5), ["stop", "exit", "copy"]);
  await host.resolve(id, true);
  await host.resolve(id, true);
  await wait(9);
  assert.deepEqual((await events()).slice(5), [
    "stop",
    "exit",
    "copy",
    "start new",
  ]);
});

test("mid-copy failure discards the candidate and restarts the untouched original", async (t) => {
  const { host, home, root, events, wait, copy } = await fixture(t);
  const tree = join(root, "tree");
  await mkdir(tree);
  await writeFile(join(tree, "a"), "saved");
  await writeFile(join(tree, "b"), "never finished");
  await host.inspect(id);
  await assert.rejects(
    host.stage(
      id,
      (async function* () {
        await copy();
        let count = 0;
        for await (const part of fleetFiles(tree, false)) {
          if (++count === 4) throw new Error("interrupted");
          yield part;
        }
      })(),
    ),
    /interrupted/,
  );
  await wait(5);
  await host.resolve(id, false);
  assert.deepEqual(await events(), [
    "start old",
    "stop",
    "exit",
    "copy",
    "start old",
  ]);
  assert.deepEqual(await readdir(home.directory), [".fleet"]);
  assert.equal(await readFile(join(home.state, "state.json"), "utf8"), "old");
  await assert.rejects(
    host.capture(async () => {
      throw new Error("full");
    }),
    /full/,
  );
  await wait(8);
  assert.deepEqual((await events()).slice(-3), ["stop", "exit", "start old"]);
});
