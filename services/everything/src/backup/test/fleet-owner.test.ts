import assert from "node:assert/strict";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type {
  ExtensionAPI,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { fleetHome } from "../../fleet/model/fleet-home.js";
import { fleetCreationDefaults } from "../../runtime/tool/fleet-creation-defaults.js";
import { fleetToolName } from "../../runtime/tool/fleet-tools.js";
import { FleetControl, serveFleetControl } from "../adapter/fleet-control.js";
import { FleetDefinitionsService } from "../adapter/fleet-definitions.js";
import { FleetMaintenance } from "../adapter/fleet-maintenance.js";
import { FleetOwner } from "../adapter/fleet-owner.js";
import { WorkspaceWriterGate } from "../adapter/workspace-writers.js";

const id = "a".repeat(32);
const other = "b".repeat(32);

// ===========================================
// Private catalog and controller without a daemon or cluster
// ===========================================

async function put(dir: string, file: string, content: string | Buffer) {
  const path = join(dir, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

/** Use the actual creation extension, including every default mount that the old owner rejected. */
async function defaultSettings() {
  let invoke!: (event: ToolCallEvent) => Promise<void>;
  await fleetCreationDefaults({
    call: async () => assert.fail("Unexpected tool"),
  })({
    on: (_name: string, fn: typeof invoke) => {
      invoke = fn;
    },
  } as unknown as ExtensionAPI);
  const input: Record<string, unknown> = {
    fleet: "team",
    remote: "ssh://fixture.invalid/project",
  };
  await invoke({
    type: "tool_call",
    toolCallId: "test",
    toolName: fleetToolName("fleet_create"),
    input,
  });
  assert.deepEqual(input.settings, {
    claude_code_mount: true,
    codex_mount: true,
    gh_mount: true,
    fleet_mcp: true,
  });
  return input.settings;
}

async function fixture(
  t: TestContext,
  legacy: () => FleetDefinitionsService = () => {
    throw new Error("Unexpected daemon RPC.");
  },
) {
  const root = await mkdtemp(join(tmpdir(), "fo-"));
  const home = fleetHome(join(root, "home"));
  const events: string[] = [];
  const fleet = new FleetMaintenance(home, () => ({
    start() {
      events.push("start");
    },
    async close() {
      events.push("stop");
    },
  }));
  await fleet.open();
  const writers = new WorkspaceWriterGate(
    { inventory: async () => [], pods: async () => 0, scale: async () => {} },
    {
      park: async () => {},
      unpark: () => {},
      beforeResume: async () => fleet.probe(),
    },
    join(root, "maintenance"),
  );
  await writers.load();
  const socket = join(root, "private", "control.sock");
  const server = await serveFleetControl(socket, fleet, writers, legacy);
  const control = new FleetControl(socket);
  const owner = new FleetOwner(control, join(root, "journal"));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fleet.close();
    await rm(root, { recursive: true, force: true });
  });
  return { owner, control, root, home, events, writers, socket };
}

/** Exercise the host independently of the trusted catalog client. */
function post(socketPath: string, path: string, data?: string) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      { socketPath, path, method: "POST", agent: false },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.once("error", reject);
    req.end(data);
  });
}

test("private requests cannot select a root or act without the matching hold and inspection", async (t) => {
  const { writers, socket, events, root } = await fixture(t);
  assert.equal(await post(socket, "/capture/" + id), 409);
  await writers.change("pause", id, false);
  for (const path of [
    "/snapshot",
    "/capture/" + other,
    "/stage/" + id,
    "/capture/../" + id,
    "/commit/" + id + "?root=" + root,
    "/abort/" + other,
    "/inspect/invalid",
  ]) {
    assert.equal(await post(socket, path), 409);
  }
  assert.equal(
    await post(socket, "/capture/" + id, JSON.stringify({ root })),
    409,
  );
  assert.equal(await post(socket, "/probe", "x"), 409);
  assert.equal(await post(socket, "/probe"), 200);
  assert.deepEqual(events, ["start"]);
});

test("disconnect during socket transfer rolls back before workspace resume", async (t) => {
  const { owner, writers, socket, events, home } = await fixture(t);
  await put(home.state, "state.json", "untouched");
  await writers.change("pause", id, false);
  await owner.inspect(id);
  const sending = request({
    socketPath: socket,
    path: "/stage/" + id,
    method: "POST",
    agent: false,
  });
  sending.on("error", () => {});
  // Begin a regular file but drop the socket after the host has written its first block.
  const header = Buffer.alloc(10);
  header[0] = 1;
  header.writeBigInt64BE(131072n, 1);
  header[9] = "z".charCodeAt(0);
  sending.write(header);
  sending.write(Buffer.alloc(65536));
  const path = join(home.directory, ".everything-fleet-next", "z");
  try {
    for (
      let i = 0;
      i < 200 && (await stat(path).catch(() => undefined))?.size !== 65536;
      i++
    )
      await delay(10);
    assert.equal((await stat(path)).size, 65536);
    assert.deepEqual(events, ["start", "stop"]);
  } finally {
    sending.destroy();
  }
  await writers.change("resume", id, false);
  assert.deepEqual(events, ["start", "stop", "start"]);
  assert.equal(
    await readFile(join(home.state, "state.json"), "utf8"),
    "untouched",
  );
  assert.deepEqual(await readdir(home.directory), [".fleet"]);
});

test("a late unsafe export entry discards the partial socket copy and permits a clean retry", async (t) => {
  const { owner, writers, root, home, events } = await fixture(t);
  const stage = join(root, "tree");
  const unsafe = join(home.state, "z-link");
  const outside = join(root, "outside");
  await writeFile(outside, "untouched");
  await put(home.state, "state.json", Buffer.alloc(256 * 1024, 42));
  await symlink(outside, unsafe);
  await writers.change("pause", id, false);
  await assert.rejects(owner.capture(stage, id));
  await writers.change("resume", id, false);
  assert.deepEqual(events, ["start", "stop", "start"]);
  await assert.rejects(stat(stage), { code: "ENOENT" });
  assert.equal(await readFile(outside, "utf8"), "untouched");
  await rm(unsafe);
  await writers.change("pause", other, false);
  await owner.capture(stage, other);
  assert.deepEqual(await readdir(join(stage, ".fleet")), ["state.json"]);
  await writers.change("resume", other, false);
});

// ===========================================
// Black box transfer
// ===========================================

test("defaults, custom remotes, worker metadata, nested and opaque files cross installs without RPC", async (t) => {
  const source = await fixture(t);
  const destination = await fixture(t);
  const local = [
    "mcp.token",
    "mcp.env",
    "gateway_session.json",
    "armada.json",
    "daemon_id",
    "kube_clusters.json",
    "kube/incarnation.json",
    "kube/jobs/one",
    "kube/abc/buildkit/ca.json",
    ".kube/config",
    ".docker/config.json",
    "bin/fleet",
    "bin/fleet-pod-linux-amd64",
    "server.version",
    "mcp.port",
    "ssh.port",
    "ssh-agent/agent.sock",
    "stale.lock",
    "sync/login/credential",
    "workspaces/team/checkout",
    "backups/hourly/armada.json",
    "logs/events",
    "fleet.log.1",
    "cache/blob",
  ];
  for (const name of local) {
    await put(source.home.state, name, "source-private");
    await put(destination.home.state, name, "destination-private");
  }
  await put(source.home.directory, ".ssh/id", "outside");
  await put(source.home.directory, ".kube/config", "outside");
  const settings = await defaultSettings();
  const state = JSON.stringify({
    fleets: Object.fromEntries(
      Array.from({ length: 300 }, (_, i) => [
        "team-" + i,
        {
          settings,
          future: { unrecognized: "x".repeat(4000) },
          remote: "git@fixture.invalid:custom",
          instances: [{ name: "metadata-only" }],
        },
      ]),
    ),
  });
  const data = {
    "state.json": Buffer.from(state),
    "config.json": Buffer.from(' { "future": {"keep":true} }\n'),
    "preferences/日本語/.unknown": Buffer.from([0, 3, 255, 41]),
    "definitions.json": Buffer.from("A regular filename inside the new folder"),
  };
  for (const [file, bytes] of Object.entries(data))
    await put(source.home.state, file, bytes);
  await mkdir(join(source.home.state, "empty"));
  await put(destination.home.state, "obsolete", "old");
  const stage = join(source.root, "fleet-definitions");
  await source.control.probe();
  await source.control.probe();
  await assert.rejects(source.owner.capture(stage, id));
  assert.deepEqual(source.events, ["start"]);
  await source.writers.change("pause", id, false);
  await assert.rejects(source.owner.capture(stage, other));
  const review = await source.owner.inspect(id);
  await source.owner.capture(stage, id);
  await source.writers.change("resume", id, false);
  assert.deepEqual(source.events, ["start", "stop", "start"]);
  assert.deepEqual(await readdir(stage), [".fleet"]);
  const tree = join(stage, ".fleet");
  for (const [file, bytes] of Object.entries(data))
    assert.deepEqual(await readFile(join(tree, file)), bytes);
  assert.deepEqual((await readdir(tree)).sort(), [
    "config.json",
    "definitions.json",
    "empty",
    "preferences",
    "state.json",
  ]);
  assert.deepEqual(await readdir(join(tree, "empty")), []);
  await destination.writers.change("pause", other, false);
  await destination.owner.inspect(other);
  await destination.owner.stage(stage, { validate: true });
  await destination.writers.change("resume", other, false);
  assert.deepEqual(destination.events, ["start"]);
  await destination.writers.change("pause", id, false);
  await destination.owner.inspect(id);
  await destination.owner.stage(stage, { id });
  assert.deepEqual(destination.events, ["start", "stop"]);
  await assert.rejects(destination.writers.change("resume", id, true));
  assert.equal(
    await readFile(join(destination.home.state, "obsolete"), "utf8"),
    "old",
  );
  await destination.owner.resolve(id, true);
  await destination.owner.resolve(id, true);
  assert.deepEqual(destination.events, ["start", "stop", "start"]);
  assert.deepEqual(await destination.owner.inspect(id), review);
  await destination.writers.change("resume", id, true);
  for (const [file, bytes] of Object.entries(data)) {
    const path = join(destination.home.state, file);
    assert.deepEqual(await readFile(path), bytes);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
  for (const name of local)
    assert.equal(
      await readFile(join(destination.home.state, name), "utf8"),
      "destination-private",
    );
  await assert.rejects(readFile(join(destination.home.state, "obsolete")), {
    code: "ENOENT",
  });
  assert.deepEqual(await readdir(destination.home.directory), [".fleet"]);
});

test("uninitialized Fleet exports an empty tree, rollback retains old bytes and commit clears them", async (t) => {
  const { owner, writers, home, root, events } = await fixture(t);
  const stage = join(root, "tree");
  await writers.change("pause", id, false);
  await owner.capture(stage, id);
  assert.deepEqual(await readdir(join(stage, ".fleet")), []);
  await put(home.state, "state.json", "arbitrary local bytes");
  await owner.inspect(id);
  await owner.stage(stage, { id });
  await owner.resolve(id, false);
  await owner.resolve(id, false);
  assert.equal(
    await readFile(join(home.state, "state.json"), "utf8"),
    "arbitrary local bytes",
  );
  await owner.inspect(id);
  await owner.stage(stage, { id });
  await owner.resolve(id, true);
  await assert.rejects(readFile(join(home.state, "state.json")), {
    code: "ENOENT",
  });
  assert.deepEqual(events, [
    "start",
    "stop",
    "start",
    "stop",
    "start",
    "stop",
    "start",
  ]);
});

test("a portable edit between inspection and stage aborts before installing anything", async (t) => {
  const { owner, writers, root, home, events } = await fixture(t);
  const stage = join(root, "tree");
  await put(stage, ".fleet/incoming", "replacement");
  await writers.change("pause", id, false);
  const first = await owner.inspect(id);
  await put(home.state, "fleet.log", "transient");
  assert.deepEqual(await owner.inspect(id), first);
  await put(home.state, "future", "edit");
  await assert.rejects(owner.stage(stage, { id }));
  await owner.resolve(id, false);
  assert.deepEqual(events, ["start", "stop", "start"]);
  assert.equal(await readFile(join(home.state, "future"), "utf8"), "edit");
});

test("nested local files and live sockets survive replacement and conflicts fail before the vote", async (t) => {
  const { owner, writers, root, home, events } = await fixture(t);
  const stage = join(root, "tree");
  const retained = join(home.state, "custom", "nested");
  await put(retained, "mcp.token", "local");
  await put(retained, "obsolete", "old");
  await put(home.state, "custom/other", "old");
  const socket = createServer();
  const listener = join(retained, "control");
  socket.listen(listener);
  await once(socket, "listening");
  try {
    const oldSocket = await stat(listener);
    const oldToken = await stat(join(retained, "mcp.token"));
    await writers.change("pause", id, false);
    await owner.capture(stage, id);
    const incoming = join(stage, ".fleet", "custom");
    assert.deepEqual(await readdir(join(incoming, "nested")), ["obsolete"]);
    await rm(incoming, { recursive: true });
    await writeFile(incoming, "ancestor conflict");
    await owner.inspect(id);
    await assert.rejects(owner.stage(stage, { id }));
    await rm(incoming);
    await put(incoming, "nested/control", "socket conflict");
    await owner.inspect(id);
    await assert.rejects(owner.stage(stage, { id }));
    assert.equal(await readFile(join(retained, "obsolete"), "utf8"), "old");
    assert.deepEqual(await readdir(home.directory), [".fleet"]);
    await rm(join(incoming, "nested", "control"));
    await put(incoming, "nested/new", "new");
    await owner.inspect(id);
    await owner.stage(stage, { id });
    await owner.resolve(id, true);
    assert.deepEqual((await readdir(retained)).sort(), [
      "control",
      "mcp.token",
      "new",
    ]);
    assert.equal((await stat(listener)).ino, oldSocket.ino);
    assert.equal((await stat(join(retained, "mcp.token"))).ino, oldToken.ino);
    assert.equal(await readFile(join(retained, "new"), "utf8"), "new");
    assert.deepEqual(await readdir(join(home.state, "custom")), ["nested"]);
    assert.equal(events.filter((event) => event === "start").length, 5);
  } finally {
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  }
});

// ===========================================
// Strict compatibility path
// ===========================================

test("legacy preview and replay use the restricted bridge and refuse mixed or unsafe archives", async (t) => {
  const methods: string[] = [];
  let preferences = {};
  const service = new FleetDefinitionsService({
    async call(method, body) {
      methods.push(method);
      switch (method) {
        case "Hello":
          return { serverVersion: "v3.2.0-beta" };
        case "ListKubeClusters":
          return {
            clusters: [
              {
                cluster: {
                  id: "fixture",
                  displayName: "everything",
                  allowPrivileged: false,
                },
              },
            ],
          };
        case "GetState":
          return { state: { fleets: {} } };
        case "GetConfig":
          return { config: preferences };
        case "SetConfig":
          preferences = (body as { config: object }).config;
          return {};
        default:
          throw new Error("Unexpected mutation.");
      }
    },
  });
  const { owner, writers, root, events } = await fixture(t, () => service);
  const doc = await service.snapshot();
  doc.preferences = { theme: { name: "Legacy" } };
  const dir = join(root, "legacy");
  await put(dir, "definitions.json", JSON.stringify(doc));
  await owner.stage(dir, { validate: true });
  assert.ok(!methods.includes("SetConfig"));
  await writers.change("pause", id, false);
  await owner.stage(dir, { id });
  await owner.resolve(id, true);
  assert.deepEqual(preferences, doc.preferences);
  assert.deepEqual(events, ["start"]);
  await put(
    dir,
    "definitions.json",
    JSON.stringify({
      ...doc,
      fleets: [
        {
          name: "team",
          remote: "file:///etc",
          settings: { customMounts: true },
        },
      ],
    }),
  );
  await assert.rejects(owner.stage(dir, { validate: true }));
  await put(dir, "definitions.json", JSON.stringify(doc));
  await mkdir(join(dir, ".fleet"));
  await assert.rejects(owner.stage(dir, { validate: true }));
});
