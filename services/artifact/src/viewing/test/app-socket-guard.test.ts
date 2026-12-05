import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AppWriterGate } from "../../backup/adapter/app-writer-gate.js";
import { AppResponseBlockedError } from "../error/app-response-blocked-error.js";
import type {
  ArtifactResponseSecrets,
  ResponseSecretOwner,
} from "../interface/artifact-response-secrets.js";
import { FreshSecretReads } from "../service/fresh-secret-reads.js";
import { hostStack, notesKey } from "./host-stack.js";
import { attempt, openSocket, socketApp } from "./socket-fixture.js";

/** Synthetic credentials; no real secret is used anywhere in these tests. */
const first = "synthetic-client-secret-0001-alpha";
const second = "synthetic-client-secret-0002-bravo";

/**
 * Provisioned credentials the test changes while sockets are open. Each lookup reports the values
 * present when it began, as a Secret read does, and can be held until the test releases it.
 */
class Provisioned implements ArtifactResponseSecrets {
  values: string[] = [];
  failing = false;
  lookups = 0;
  /** Lookups wait for `release` while this is set. */
  private held: (() => void)[] | undefined;
  /** How long each lookup takes. */
  latency = 0;

  async read(): Promise<readonly string[]> {
    this.lookups++;
    const values = [...this.values];
    const failing = this.failing;
    if (this.held)
      await new Promise<void>((resolve) => this.held!.push(resolve));
    if (this.latency) await delay(this.latency);
    if (failing) throw new AppResponseBlockedError();
    return values;
  }

  hold(): void {
    this.held = [];
  }

  release(): void {
    const held = this.held ?? [];
    this.held = undefined;
    for (const resume of held) resume();
  }
}

/** Wait until `check` holds. */
async function until(check: () => boolean): Promise<void> {
  while (!check()) await delay(5);
}

/** Both hosts with WebSocket apps whose output the test writes, behind credentials it controls. */
async function guardedStack(
  context: TestContext,
  notesHeaders: string[] = [],
  writers?: AppWriterGate,
) {
  const secrets = new Provisioned();
  const notes = socketApp({ headers: notesHeaders, echo: false });
  const board = socketApp({ echo: false });
  const stack = await hostStack(
    context,
    { sockets: { notes: notes.server, board: board.server } },
    secrets,
    writers,
  );
  const boardUrl = `ws://127.0.0.1:${stack.ports.publicApps}/board/socket`;
  /** A visitor's socket to the public app, and the app's end of it. */
  async function visit() {
    const arrived = board.next();
    const viewer = await openSocket(context, boardUrl, {
      host: "127.0.0.1:8082",
    });
    return { viewer, app: await arrived };
  }
  return { ...stack, secrets, notes, board, visit };
}

test("an app's handshake fields, its messages whole, split, or encoded, and its close reason never carry its credential to the viewer", async (context) => {
  const { secrets, visit, ports, notesApp, boardApp } = await guardedStack(
    context,
    [`Set-Cookie: session=${first}; Path=/`],
  );
  secrets.values = [first];
  // A credential in the app's handshake answer: no socket opens, and nothing of the answer is relayed.
  const header = await attempt(
    `http://127.0.0.1:${ports.artifact}/notes/socket`,
    {
      host: "localhost:8081",
      "x-api-key": notesKey,
    },
  );
  assert.equal(header.status, 502);
  assert.equal(header.headers["set-cookie"], undefined);
  assert.doesNotMatch(header.body, new RegExp(first));
  assert.equal(notesApp.upgrades.length, 1);
  // Split across two messages: the second, which completes it, is never sent.
  const split = await visit();
  split.app.socket.send("ordinary output");
  split.app.socket.send(first.slice(0, 12));
  split.app.socket.send(first.slice(12));
  assert.equal((await split.viewer.inbox.closed).code, 1008);
  assert.deepEqual(split.viewer.inbox.texts(), [
    "ordinary output",
    first.slice(0, 12),
  ]);
  assert.doesNotMatch(split.viewer.inbox.texts().join(""), new RegExp(first));
  assert.equal((await split.app.inbox.closed).code, 1001);
  // Encoded in a binary message.
  const encoded = await visit();
  encoded.app.socket.send(Buffer.from(Buffer.from(first).toString("base64")), {
    binary: true,
  });
  assert.equal((await encoded.viewer.inbox.closed).code, 1008);
  assert.deepEqual(encoded.viewer.inbox.messages, []);
  // In the app's close reason.
  const closing = await visit();
  closing.app.socket.close(4002, `leaving with ${first}`);
  assert.deepEqual(await closing.viewer.inbox.closed, {
    code: 1008,
    reason: "",
  });
  // When the credentials can't be read, the app isn't contacted at all.
  secrets.failing = true;
  const before = boardApp.upgrades.length;
  const unreadable = await attempt(
    `http://127.0.0.1:${ports.publicApps}/board/socket`,
    {
      host: "127.0.0.1:8082",
    },
  );
  assert.equal(unreadable.status, 502);
  assert.equal(boardApp.upgrades.length, before);
});

test("a credential granted while the app's output is in flight is protected before that output is released, without waiting for a periodic check", async (context) => {
  // No interval runs in this test, so no periodic recheck or ping can be what protects the output.
  context.mock.timers.enable({ apis: ["setInterval"] });
  const { secrets, visit } = await guardedStack(context);
  const { viewer, app } = await visit();
  secrets.hold();
  const lookups = secrets.lookups;
  app.socket.send("before the grant");
  // The lookup for that message has begun, and only then is the credential granted.
  await until(() => secrets.lookups > lookups);
  secrets.values = [first];
  app.socket.send(`token=${first}`);
  await delay(20);
  assert.deepEqual(viewer.inbox.messages, []);
  secrets.release();
  assert.equal((await viewer.inbox.closed).code, 1008);
  assert.deepEqual(viewer.inbox.texts(), ["before the grant"]);
});

test("after a rotation both the new and the previous credential stay protected, and ordinary output still flows", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const { secrets, visit } = await guardedStack(context);
  secrets.values = [first];
  const leaksNew = await visit();
  const leaksPrevious = await visit();
  secrets.values = [second];
  for (const { app } of [leaksNew, leaksPrevious])
    app.socket.send("still fine");
  await leaksNew.viewer.inbox.receive(1);
  await leaksPrevious.viewer.inbox.receive(1);
  leaksNew.app.socket.send(`rotated ${second}`);
  leaksPrevious.app.socket.send(`previous ${first}`);
  for (const { viewer } of [leaksNew, leaksPrevious]) {
    assert.equal((await viewer.inbox.closed).code, 1008);
    assert.deepEqual(viewer.inbox.texts(), ["still fine"]);
  }
});

test("a credential lookup that fails while a socket is open closes it before the app's output is released", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const { secrets, visit } = await guardedStack(context);
  const { viewer, app } = await visit();
  secrets.failing = true;
  app.socket.send("unchecked output");
  assert.equal((await viewer.inbox.closed).code, 1011);
  assert.deepEqual(viewer.inbox.messages, []);
});

test("one app's sockets share their lookups: a broadcast to five viewers takes one lookup after the one already running", async (context) => {
  const { secrets, visit, board } = await guardedStack(context);
  const visits = [];
  for (let index = 0; index < 5; index++) visits.push(await visit());
  secrets.latency = 50;
  const lookups = secrets.lookups;
  for (const connection of board.connections)
    connection.socket.send("to everyone");
  await Promise.all(visits.map(({ viewer }) => viewer.inbox.receive(1)));
  assert.ok(
    secrets.lookups - lookups <= 2,
    `${secrets.lookups - lookups} lookups`,
  );
});

test("a handshake abandoned, or closed by maintenance, while its credentials are read never reaches the app, and one abandoned after the app accepted closes the app's side", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "app-socket-guard-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const writers = new AppWriterGate(directory, {
    inventory: async () => [],
    pause: async () => {},
    resume: async () => {},
    cleanReaders: async () => {},
  });
  await writers.initialize();
  const { secrets, ports, board, boardApp } = await guardedStack(
    context,
    [],
    writers,
  );
  const url = `http://127.0.0.1:${ports.publicApps}/board/socket`;
  const host = { host: "127.0.0.1:8082" };
  /** Start a handshake and wait until its credential lookup has begun and is held. */
  async function heldHandshake() {
    const lookups = secrets.lookups;
    const abort = new AbortController();
    const answer = attempt(url, host, abort.signal).catch(() => undefined);
    await until(() => secrets.lookups > lookups);
    return { abort, answer };
  }
  // The viewer leaves while the lookup before contacting the app runs.
  secrets.hold();
  const left = await heldHandshake();
  left.abort.abort();
  await left.answer;
  await delay(50);
  secrets.release();
  await delay(100);
  assert.equal(boardApp.upgrades.length, 0);
  // Maintenance begins meanwhile: it closes the handshake's connection and can pause promptly.
  secrets.hold();
  const drained = await heldHandshake();
  const id = "0123456789abcdef0123456789abcdef";
  await writers.pause(id);
  assert.equal(await drained.answer, undefined);
  secrets.release();
  await delay(100);
  assert.equal(boardApp.upgrades.length, 0);
  await writers.resume(id, false);
  // The viewer leaves after the app accepted, while the app's answer is checked: the app's side closes.
  secrets.hold();
  const late = await heldHandshake();
  const arrived = board.next();
  const lookups = secrets.lookups;
  secrets.release();
  secrets.hold();
  await until(() => secrets.lookups > lookups);
  const app = await arrived;
  late.abort.abort();
  await late.answer;
  await delay(50);
  secrets.release();
  assert.equal((await app.inbox.closed).code, 1006);
  assert.equal(boardApp.upgrades.length, 1);
});

test("fresh reads begin after their callers ask, are shared while waiting, and fail for every caller sharing one", async () => {
  const release = {
    id: "app",
    ownerId: "owner",
    liveDeployment: 1,
  } satisfies ResponseSecretOwner;
  const other = { ...release, liveDeployment: 2 };
  const started: string[][] = [];
  let values = ["one"];
  let failNext = false;
  const gates: (() => void)[] = [];
  const reads = new FreshSecretReads({
    read: async () => {
      const seen = [...values];
      const fail = failNext;
      started.push(seen);
      await new Promise<void>((resolve) => gates.push(resolve));
      if (fail) throw new AppResponseBlockedError();
      return seen;
    },
  });
  const firstRead = reads.read(release);
  // Asked while the first lookup runs: they share the next one, which begins after it.
  values = ["two"];
  const joined = [reads.read(release), reads.read(release)];
  const separate = reads.read(other);
  assert.equal(started.length, 2);
  gates.shift()!();
  assert.deepEqual(await firstRead, ["one"]);
  await until(() => started.length === 3);
  gates.shift()!();
  gates.shift()!();
  assert.deepEqual(await Promise.all(joined), [["two"], ["two"]]);
  assert.deepEqual(await separate, ["two"]);
  // A failed lookup rejects every caller that shared it.
  const running = reads.read(release);
  const failing = [reads.read(release), reads.read(release)];
  failNext = true;
  gates.shift()!();
  assert.deepEqual(await running, ["two"]);
  await until(() => started.length === 5);
  gates.shift()!();
  for (const read of failing)
    await assert.rejects(read, AppResponseBlockedError);
  assert.equal(started.length, 5);
});
