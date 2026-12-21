import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  fleetFiles,
  inspectFleet,
  receiveFleet,
} from "../adapter/fleet-files.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "ff-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const live = join(root, "live"),
    incoming = join(root, "incoming");
  return { root, live, incoming };
}

// ===========================================
// Regular files only
// ===========================================

test("missing and empty Fleet folders have the same review and transfer with no fabricated files", async (t) => {
  const { live, incoming } = await fixture(t);
  const empty = await inspectFleet(live, true);
  await assert.rejects(inspectFleet(live, false));
  await receiveFleet(fleetFiles(live, true), incoming);
  assert.deepEqual(await readdir(incoming), []);
  assert.deepEqual(await inspectFleet(incoming, false), empty);
});

test("never follows symbolic links, hard links, FIFOs or links used as a root", async (t) => {
  const { root, live, incoming } = await fixture(t);
  const outside = join(root, "private"),
    path = join(live, "z");
  await writeFile(outside, "never copied");
  await symlink(root, live);
  await assert.rejects(inspectFleet(live, true));
  await rm(live);
  await mkdir(live);
  await writeFile(join(live, "a"), "first safe file");
  for (const prepare of [
    () => symlink(outside, path),
    () => symlink(root, path),
    () => link(outside, path),
    () => execFileSync("mkfifo", [path], { env: { PATH: "/usr/bin:/bin" } }),
  ]) {
    await prepare();
    await assert.rejects(inspectFleet(live, false));
    await assert.rejects(receiveFleet(fleetFiles(live, true), incoming));
    await assert.rejects(stat(incoming), { code: "ENOENT" });
    await rm(path);
  }
  assert.equal(await readFile(outside, "utf8"), "never copied");
});

test("a live socket is ignored and neither sockets nor protected names are valid archive members", async (t) => {
  const { live, incoming } = await fixture(t);
  await mkdir(live);
  const socket = createServer();
  socket.listen(join(live, "custom-control"));
  await once(socket, "listening");
  try {
    await receiveFleet(fleetFiles(live, true), incoming);
    assert.deepEqual(await readdir(incoming), []);
    await assert.rejects(inspectFleet(live, false));
  } finally {
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  }
  for (const name of [
    "mcp.token",
    ".mcp.token.tmp-45",
    "mcp.env",
    "armada.json",
    "armada.json.bak",
    ".armada.json.tmp",
    "gateway_session.json",
    "access_token",
    "access-token",
    "kubeconfig.yaml",
    "fleet.sock",
    "ssh-agent",
    "server.lock",
    "spawn.lock",
    "kube",
    "kube_clusters.json",
    "daemon_id",
    "bin",
    ".kube",
    "workspaces",
    "backups",
    "sync",
  ]) {
    await writeFile(join(live, name), "excluded");
    await assert.rejects(inspectFleet(live, false), /Unsupported Fleet file/);
    await rm(join(live, name));
  }
});

test("names must round trip as exact UTF-8, including a literal replacement character", async (t) => {
  const { live, incoming } = await fixture(t);
  await mkdir(live);
  await writeFile(join(live, "test\uFFFD"), "literal");
  await receiveFleet(fleetFiles(live, true), incoming);
  assert.equal(await readFile(join(incoming, "test\uFFFD"), "utf8"), "literal");
  await writeFile(
    Buffer.concat([Buffer.from(join(live, "test")), Buffer.of(255)]),
    "invalid",
  );
  await assert.rejects(inspectFleet(live, true));
});

test("an inherited volume group does not carry special permissions into a projection", async (t) => {
  const { root, live, incoming } = await fixture(t);
  await mkdir(live);
  await chmod(root, 0o2700);
  const nested = join(live, "settings");
  await mkdir(nested);
  await chmod(nested, 0o2700);
  const file = join(nested, "opaque");
  await writeFile(file, "safe");
  await receiveFleet(fleetFiles(live, true), incoming);
  for (const path of [incoming, join(incoming, "settings")])
    assert.equal((await stat(path)).mode & 0o7777, 0o700);
  await chmod(file, 0o1600);
  await assert.rejects(inspectFleet(live, true));
});

// ===========================================
// Untrusted private stream
// ===========================================

/** Deliberately malformed messages exercise the host independently of catalog validation. */
function header(name: string | Buffer, size: bigint) {
  const bytes = Buffer.from(name);
  const field = Buffer.alloc(9);
  field.writeUInt8(bytes.length);
  field.writeBigInt64BE(size, 1);
  return Buffer.concat([field, bytes]);
}

async function* parts(...buffers: Buffer[]) {
  for (const data of buffers) yield data;
}

test("rejects traversal, private names, invalid sizes, depth, duplicates, truncation and trailing input", async (t) => {
  const { root, incoming } = await fixture(t);
  const close = Buffer.of(0);
  const file = header("opaque", 0n);
  for (const input of [
    ...[
      ".",
      "..",
      "../outside",
      "/outside",
      "a/b",
      "a\\b",
      "a\0b",
      "a\nb",
      "mcp.token",
      "gateway_session.json",
      "armada.json",
      "bin",
      "kube",
      "server.lock",
    ].map((name) => parts(header(name, 0n), close)),
    parts(header(Buffer.of(255), 0n), close),
    parts(header("bad", -2n), close),
    parts(header("oversize", 128n * 1024n ** 3n + 1n), close),
    parts(header("nested", -1n), header("mcp.env", 0n), close, close),
    parts(
      ...Array.from({ length: 64 }, () => header("x", -1n)),
      Buffer.alloc(65),
    ),
    parts(file, file, close),
    parts(header("file", 30n), Buffer.alloc(18)),
    parts(file),
    parts(header("dir", -1n), close),
    parts(close, close),
  ]) {
    await assert.rejects(receiveFleet(input, incoming));
    assert.deepEqual(await readdir(root), []);
  }
});

test("arbitrary split points preserve bytes, including zero-length files, without importing modes", async (t) => {
  const { live, incoming } = await fixture(t);
  await mkdir(live);
  await writeFile(join(live, "file"), Buffer.from([0, 255, 12, 13]), {
    mode: 0o755,
  });
  await writeFile(join(live, "empty"), "");
  await receiveFleet(
    (async function* () {
      for await (const bytes of fleetFiles(live, false))
        for (const byte of bytes) yield Buffer.of(byte);
    })(),
    incoming,
  );
  assert.deepEqual(
    await inspectFleet(live, true),
    await inspectFleet(incoming, false),
  );
  assert.equal((await stat(join(incoming, "file"))).mode & 0o777, 0o600);
});
