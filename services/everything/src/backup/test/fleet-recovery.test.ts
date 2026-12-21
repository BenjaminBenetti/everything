import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { FleetCli } from "../../fleet/adapter/fleet-cli.js";
import { fleetHome } from "../../fleet/model/fleet-home.js";
import { FleetDaemon } from "../../fleet/service/fleet-daemon.js";
import { FleetHost } from "../../fleet/service/fleet-host.js";
import { fleetFiles } from "../adapter/fleet-files.js";
import { FleetMaintenance } from "../adapter/fleet-maintenance.js";

const id = "1".repeat(32);
const names = ["state.json", "custom"];
const idle = async () => {};

/** Hold an operation at a known boundary until the test releases it. */
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

/** Record the exact generation a fresh supervisor sees before it can change any files. */
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "fr-"));
  const home = fleetHome(join(root, "home"));
  const incoming = join(root, "incoming");
  await mkdir(home.state, { recursive: true });
  await mkdir(incoming);
  for (const name of names) {
    await writeFile(join(home.state, name), "old");
    await writeFile(join(incoming, name), "new");
  }
  await writeFile(home.mcpToken, "local");
  const starts: string[][] = [];
  const controller = () =>
    new FleetMaintenance(home, () => ({
      start() {
        starts.push(
          names.map((name) => readFileSync(join(home.state, name), "utf8")),
        );
      },
      close: idle,
    }));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, home, incoming, controller, starts };
}

// ===========================================
// Durable replacement replay
// ===========================================

for (const phase of ["ready", "retiring", "installing", "installed"]) {
  test(
    "recovery serves exactly one complete generation after interruption in " +
      phase,
    async (t) => {
      const { controller, home, incoming, starts } = await fixture(t);
      const first = controller();
      await first.open();
      await first.inspect(id);
      await first.stage(id, fleetFiles(incoming, false));
      await first.close();

      // Reconstruct the durable prefix after one atomic rename and before its phase changed.
      const moved = phase === "ready" ? 0 : phase === "retiring" ? 1 : 2;
      const installed =
        phase === "installed" ? 2 : phase === "installing" ? 1 : 0;
      for (const name of names.slice(0, moved))
        await rename(
          join(home.state, name),
          join(home.directory, ".everything-fleet-previous", name),
        );
      for (const name of names.slice(0, installed))
        await rename(
          join(home.directory, ".everything-fleet-next", name),
          join(home.state, name),
        );
      await writeFile(
        join(home.directory, ".everything-fleet-decision"),
        JSON.stringify({ id, phase }),
      );

      const recovered = controller();
      try {
        await recovered.open();
        assert.deepEqual(starts, [["old", "old"]]);
        assert.throws(() => recovered.probe());
        await assert.rejects(recovered.resolve("2".repeat(32), true));
        if (phase !== "ready")
          await assert.rejects(recovered.resolve(id, false));
        assert.deepEqual(starts, [["old", "old"]]);
        await recovered.resolve(id, true);
        await writeFile(join(home.state, "custom"), "after restart");
        await recovered.resolve(id, true);
        assert.equal(
          await readFile(join(home.state, "custom"), "utf8"),
          "after restart",
        );
        assert.deepEqual(starts, [
          ["old", "old"],
          ["new", "new"],
        ]);
        assert.deepEqual(await readdir(home.directory), [".fleet"]);
        assert.equal(await readFile(home.mcpToken, "utf8"), "local");
      } finally {
        await recovered.close();
      }
    },
  );
}

test("an interrupted precommit copy is never activated and a repeated abort resumes only once", async (t) => {
  const { controller, home, starts } = await fixture(t);
  await writeFile(
    join(home.directory, ".everything-fleet-decision"),
    JSON.stringify({ id, phase: "copying" }),
  );
  const next = join(home.directory, ".everything-fleet-next");
  await mkdir(next);
  await writeFile(join(next, "state.json"), "partial");
  const recovered = controller();
  try {
    await recovered.open();
    await assert.rejects(recovered.resolve(id, true));
    assert.deepEqual(starts, []);
    await recovered.resolve(id, false);
    await recovered.resolve(id, false);
    assert.deepEqual(starts, [["old", "old"]]);
    assert.deepEqual(await readdir(home.directory), [".fleet"]);
  } finally {
    await recovered.close();
  }
});

test("a stale staging directory is never silently deleted or adopted", async (t) => {
  const { controller, home, incoming, starts } = await fixture(t);
  const host = controller();
  const previous = join(home.directory, ".everything-fleet-previous");
  await mkdir(previous);
  await writeFile(join(previous, "keep"), "unrelated");
  await host.open();
  try {
    await host.inspect(id);
    await assert.rejects(
      host.stage(id, fleetFiles(incoming, false)),
      /Unexpected Fleet staging/,
    );
    await host.resolve(id, false);
    assert.equal(await readFile(join(previous, "keep"), "utf8"), "unrelated");
    assert.deepEqual(starts, [
      ["old", "old"],
      ["old", "old"],
    ]);
  } finally {
    await host.close();
  }
});

// ===========================================
// In-flight writers, retries and shutdown
// ===========================================

test("refuse linked native locks or a lock substituted after startup", async (t) => {
  const { controller, home, root, starts } = await fixture(t);
  const path = join(home.state, "spawn.lock"),
    outside = join(root, "outside");
  await writeFile(outside, "private");
  for (const make of [link, symlink]) {
    await make(outside, path);
    await assert.rejects(controller().open());
    await rm(path);
  }
  assert.deepEqual(starts, []);
  const host = controller();
  await host.open();
  try {
    await rename(path, join(root, "moved"));
    await writeFile(path, "changed");
    let copied = false;
    await assert.rejects(
      host.capture(async () => {
        copied = true;
      }),
      /lock changed/,
    );
    assert.equal(copied, false);
    assert.equal(await readFile(outside, "utf8"), "private");
  } finally {
    await host.close();
  }
});

test(
  "an interrupted connection command has actually exited before the copy",
  { timeout: 10000 },
  async (t) => {
    const { home, root } = await fixture(t);
    const checking = join(root, "checking"),
      busy = join(root, "busy");
    const executable = join(root, "client");
    await writeFile(
      executable,
      '#!/bin/sh\nexec 9>"$BUSY"\n/usr/bin/flock -n 9 || exit 1\necho started > "$CHECKING"\nexec /bin/sleep 15\n',
      { mode: 0o700 },
    );
    const client = new FleetCli(executable, { CHECKING: checking, BUSY: busy });
    let attempts = 0;
    const host = new FleetMaintenance(
      home,
      () =>
        new FleetHost(
          { install: idle },
          { apply: idle },
          { start: idle, close: idle },
          {
            apply: async (signal) => {
              if (++attempts === 1) await client.run(["cluster", "ls"], signal);
            },
          },
          {
            find: async () => ({ url: "http://127.0.0.1/", token: "fixture" }),
          },
          () => assert.fail("Unexpected startup failure."),
        ),
    );
    const compete = () =>
      spawnSync("/usr/bin/flock", ["-n", busy, "/bin/true"], { env: {} })
        .status;
    try {
      await host.open();
      for (
        let i = 0;
        i < 100 && !(await readFile(checking).catch(() => undefined));
        i++
      )
        await delay(20);
      assert.equal(compete(), 1);
      await host.capture(async () => {
        assert.equal(compete(), 0);
      });
      await delay(20);
      assert.equal(attempts, 2);
    } finally {
      await host.close();
    }
  },
);

test("the client spawn lock lasts until shutdown drains all ordinary clients", async (t) => {
  const { controller, home } = await fixture(t);
  const host = controller();
  await host.open();
  const drained = barrier();
  const closed = host.close(drained.promise);
  await delay(20);
  const compete = () =>
    spawnSync(
      "/usr/bin/flock",
      ["-n", join(home.state, "spawn.lock"), "/bin/true"],
      { env: {} },
    ).status;
  assert.throws(() => host.probe());
  assert.equal(compete(), 1);
  drained.resolve();
  await closed;
  assert.equal(compete(), 0);
});

test("a different server holder delays the copy, queued transfers serialize and shutdown suppresses restart", async (t) => {
  const { home, controller, starts } = await fixture(t);
  const holder = await open(join(home.state, "server.lock"), "w");
  assert.equal(
    spawnSync("/usr/bin/flock", ["-n", "3"], {
      stdio: ["ignore", "ignore", "ignore", holder.fd],
      env: {},
    }).status,
    0,
  );
  const host = controller();
  await host.open();
  const entered = barrier();
  const finish = barrier();
  let copying = false;
  const first = host.capture(async () => {
    copying = true;
    entered.resolve();
    await finish.promise;
    copying = false;
  });
  await delay(80);
  assert.equal(copying, false);
  await holder.close();
  await entered.promise;
  const second = host.capture(async () => assert.fail("Overlapping copy"));
  const rejected = assert.rejects(second, /held/);
  const stopped = host.close();
  assert.equal(copying, true);
  finish.resolve();
  await Promise.all([first, rejected, stopped]);
  assert.deepEqual(starts, [["old", "old"]]);
});

test("stopping in an in-flight startup drains it without launching a late writer", async (t) => {
  const { home } = await fixture(t);
  let starts = 0;
  const entered = barrier();
  const finish = barrier();
  const host = new FleetMaintenance(
    home,
    () =>
      new FleetHost(
        {
          install: async () => {
            entered.resolve();
            await finish.promise;
          },
        },
        { apply: idle },
        {
          start: async () => {
            starts++;
          },
          close: idle,
        },
        { apply: idle },
        { find: async () => ({ url: "http://127.0.0.1/", token: "fixture" }) },
        () => assert.fail("Unexpected retry."),
      ),
  );
  await host.open();
  await entered.promise;
  let copied = false;
  const capture = host.capture(async () => {
    assert.equal(starts, 0);
    copied = true;
  });
  await delay(20);
  assert.equal(copied, false);
  finish.resolve();
  await capture;
  await delay(20);
  assert.equal(starts, 1);
  await host.close();
});

test("a crashed daemon in backoff can be captured and cannot respawn during the copy", async (t) => {
  const { home, root } = await fixture(t);
  const executable = join(root, "crash"),
    runs = join(root, "runs");
  await writeFile(executable, '#!/bin/sh\necho run >> "$RUNS"\nexit 1\n', {
    mode: 0o700,
  });
  const crashed = barrier();
  const host = new FleetMaintenance(
    home,
    () =>
      new FleetHost(
        { install: idle },
        { apply: idle },
        new FleetDaemon(
          executable,
          { HOME: home.directory, RUNS: runs },
          home.socket,
          () => crashed.resolve(),
        ),
        { apply: idle },
        { find: async () => assert.fail("No server is listening.") },
        () => {},
      ),
  );
  try {
    await host.open();
    await crashed.promise;
    await host.capture(async (files) => {
      for await (const _part of files) {
        /* consume every member */
      }
      await delay(1100);
      assert.equal(await readFile(runs, "utf8"), "run\n");
    });
    for (let i = 0; i < 50 && (await readFile(runs, "utf8")) === "run\n"; i++)
      await delay(20);
    assert.equal(await readFile(runs, "utf8"), "run\nrun\n");
  } finally {
    await host.close();
  }
});
