import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { owner } from "../../artifact/test/artifact-fixture.js";
import { AppWriterGate } from "../../backup/adapter/app-writer-gate.js";
import {
  appMessageBytes,
  appSocketLimit,
  appSocketPingInterval,
  appSocketRecheckInterval,
} from "../config/app-sockets.js";
import { expire, issuePass } from "./view-fixture.js";
import { hostStack, notesKey } from "./host-stack.js";
import { advance, attempt, openSocket, socketApp } from "./socket-fixture.js";

/** Both hosts with WebSocket apps behind notes and board, and ways to open their sockets. */
async function lifecycleStack(
  context: TestContext,
  options: { writers?: AppWriterGate; boardPongs?: boolean } = {},
) {
  const notes = socketApp({ echo: false });
  const board = socketApp({ autoPong: options.boardPongs ?? true });
  const stack = await hostStack(
    context,
    { sockets: { notes: notes.server, board: board.server } },
    undefined,
    options.writers,
  );
  const record = (slug: string) =>
    [...stack.artifacts.records.values()].find((app) => app.slug === slug)!;
  /** Change an app's stored record, as its owner or the reconciler would. */
  const change = (slug: string, changes: object) => {
    const app = record(slug);
    stack.artifacts.records.set(app.id, { ...app, ...changes });
  };
  /** A visitor's socket to the public app, and the app's end of it. */
  async function visitBoard() {
    const arrived = board.next();
    const viewer = await openSocket(
      context,
      `ws://127.0.0.1:${stack.ports.publicApps}/board/socket`,
      { host: "127.0.0.1:8082" },
    );
    return { viewer, app: await arrived };
  }
  /** A teammate's or owner's socket to the private app with this Authorization or cookie. */
  async function openNotes(headers: Record<string, string>) {
    const arrived = notes.next();
    const viewer = await openSocket(
      context,
      `ws://127.0.0.1:${stack.ports.artifact}/notes/socket`,
      { host: "localhost:8081", ...headers },
    );
    return { viewer, app: await arrived };
  }
  async function session(): Promise<string> {
    const view = await stack.access.grant(owner, { slug: "notes" });
    const code = new URL(view.url).searchParams.get("code")!;
    return `everything-artifact-session=${(await stack.access.redeem(code))!.sessionToken}`;
  }
  return { ...stack, change, visitBoard, openNotes, session };
}

/** Run one admission recheck period in ping-sized steps. */
const recheck = (context: TestContext) =>
  advance(context, appSocketRecheckInterval, appSocketPingInterval);

test("an open socket repeats its admission: an expired pass, a removed API key, a visibility change, a stop, or a redeploy ends it within one recheck", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const stack = await lifecycleStack(context);
  const pass = await issuePass(stack.passes, owner, "notes");
  const passed = await stack.openNotes({
    authorization: `Bearer ${pass.token}`,
  });
  const owned = await stack.openNotes({ cookie: await stack.session() });
  const keyed = await stack.openNotes({ "x-api-key": notesKey });
  const visitor = await stack.visitBoard();
  await recheck(context);
  // Nothing changed: every socket is still open.
  for (const { viewer } of [passed, owned, keyed, visitor])
    assert.equal(viewer.socket.readyState, viewer.socket.OPEN);
  expire(stack.storedPasses[0]!);
  stack.revokedKeys.add(notesKey);
  stack.change("board", { visibility: "private" });
  await recheck(context);
  assert.equal((await passed.viewer.inbox.closed).code, 1008);
  assert.equal((await passed.app.inbox.closed).code, 1001);
  assert.equal((await keyed.viewer.inbox.closed).code, 1008);
  assert.equal((await visitor.viewer.inbox.closed).code, 1008);
  assert.equal(owned.viewer.socket.readyState, owned.viewer.socket.OPEN);
  stack.change("notes", { liveDeployment: 2 });
  await recheck(context);
  assert.equal((await owned.viewer.inbox.closed).code, 1012);
  const stopped = await stack.openNotes({ cookie: await stack.session() });
  stack.change("notes", { running: false });
  await recheck(context);
  assert.equal((await stopped.viewer.inbox.closed).code, 1012);
  stack.change("notes", { running: true });
  const madePublic = await stack.openNotes({ cookie: await stack.session() });
  stack.change("notes", { visibility: "public" });
  await recheck(context);
  assert.equal((await madePublic.viewer.inbox.closed).code, 1008);
});

test("a side that stops answering pings is disconnected, and the other side is told it went away", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const stack = await lifecycleStack(context, { boardPongs: false });
  const silent = await stack.visitBoard();
  const answering = await stack.openNotes({ cookie: await stack.session() });
  await advance(context, 2 * appSocketPingInterval, appSocketPingInterval);
  assert.equal((await silent.viewer.inbox.closed).code, 1001);
  assert.equal(
    answering.viewer.socket.readyState,
    answering.viewer.socket.OPEN,
  );
});

test("app maintenance closes open sockets so the backup can pause, refuses new ones until it ends, and then admits them again", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "app-sockets-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const writers = new AppWriterGate(directory, {
    inventory: async () => [],
    pause: async () => {},
    resume: async () => {},
    cleanReaders: async () => {},
  });
  await writers.initialize();
  const stack = await lifecycleStack(context, { writers });
  const visitor = await stack.visitBoard();
  const owned = await stack.openNotes({ cookie: await stack.session() });
  const id = "0123456789abcdef0123456789abcdef";
  const started = Date.now();
  await writers.pause(id);
  assert.ok(Date.now() - started < 5_000, "the sockets drained promptly");
  for (const { viewer, app } of [visitor, owned]) {
    assert.equal((await viewer.inbox.closed).code, 1013);
    assert.equal((await app.inbox.closed).code, 1001);
  }
  const during = await attempt(
    `http://127.0.0.1:${stack.ports.publicApps}/board/socket`,
    {
      host: "127.0.0.1:8082",
    },
  );
  assert.equal(during.status, 503);
  assert.equal(stack.boardApp.upgrades.length, 1);
  await writers.resume(id, false);
  const after = await stack.visitBoard();
  after.viewer.socket.close(1000);
  await after.viewer.inbox.closed;
});

test("closing a host ends its sockets as going away instead of waiting on them", async (context) => {
  const stack = await lifecycleStack(context);
  const visitor = await stack.visitBoard();
  await stack.hosts.publicApps.close();
  assert.equal((await visitor.viewer.inbox.closed).code, 1001);
  assert.equal((await visitor.app.inbox.closed).code, 1001);
});

test("a message over the limit closes its sender's side with 1009 and the other side as going away, without reaching it", async (context) => {
  const stack = await lifecycleStack(context);
  const fromViewer = await stack.visitBoard();
  fromViewer.viewer.socket.send(Buffer.alloc(appMessageBytes + 1), {
    binary: true,
  });
  assert.equal((await fromViewer.viewer.inbox.closed).code, 1009);
  assert.equal((await fromViewer.app.inbox.closed).code, 1001);
  assert.deepEqual(fromViewer.app.inbox.messages, []);
  const fromApp = await stack.visitBoard();
  fromApp.app.socket.send(Buffer.alloc(appMessageBytes + 1), { binary: true });
  assert.equal((await fromApp.app.inbox.closed).code, 1009);
  assert.equal((await fromApp.viewer.inbox.closed).code, 1001);
  assert.deepEqual(fromApp.viewer.inbox.messages, []);
  // A message of exactly the limit is relayed.
  const atLimit = await stack.visitBoard();
  atLimit.viewer.socket.send(Buffer.alloc(appMessageBytes, 7), {
    binary: true,
  });
  const [echoed] = await atLimit.viewer.inbox.receive(1);
  assert.equal(echoed!.data.length, appMessageBytes);
});

test("a viewer that reads slowly still gets every large message whole and in order", async (context) => {
  const stack = await lifecycleStack(context);
  const { viewer, app } = await stack.visitBoard();
  viewer.socket.pause();
  const count = 24;
  for (let index = 0; index < count; index++)
    app.socket.send(Buffer.alloc(256 * 1024, index), { binary: true });
  await delay(200);
  viewer.socket.resume();
  const received = await viewer.inbox.receive(count);
  assert.deepEqual(
    received.map(({ data }) => [data.length, data[0], data.at(-1)]),
    Array.from({ length: count }, (_, index) => [256 * 1024, index, index]),
  );
});

test("each host keeps a bounded number of sockets and admits another once one closes", async (context) => {
  const stack = await lifecycleStack(context);
  const open = [];
  for (let index = 0; index < appSocketLimit; index++)
    open.push(await stack.visitBoard());
  const url = `http://127.0.0.1:${stack.ports.publicApps}/board/socket`;
  const over = await attempt(url, { host: "127.0.0.1:8082" });
  assert.equal(over.status, 503);
  assert.equal(stack.boardApp.upgrades.length, appSocketLimit);
  // The private host counts its own sockets.
  const owned = await stack.openNotes({ "x-api-key": notesKey });
  owned.viewer.socket.close(1000);
  open[0]!.viewer.socket.close(1000);
  await open[0]!.viewer.inbox.closed;
  await delay(50);
  const next = await stack.visitBoard();
  next.viewer.socket.close(1000);
  for (const { viewer } of open) viewer.socket.terminate();
});
