import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyBaseLogger } from "fastify";
import { WebSocket } from "ws";
import {
  appMessageOverhead,
  appSocketHighWater,
  appSocketPingInterval,
} from "../config/app-sockets.js";
import { AppResponseBlockedError } from "../error/app-response-blocked-error.js";
import { AppSocketRelay } from "../service/app-socket-relay.js";
import { FreshSecretReads } from "../service/fresh-secret-reads.js";

/** One side of a relayed socket that records what the relay does with it and writes only on demand. */
class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  isPaused = false;
  terminated = false;
  /** Messages handed to this side; `written` reports one written to its connection. */
  readonly sent: { data: Buffer; binary: boolean; written: () => void }[] = [];

  pause(): void {
    this.isPaused = true;
  }

  resume(): void {
    this.isPaused = false;
  }

  send(data: Buffer, options: { binary: boolean }, written: () => void): void {
    this.sent.push({ data, binary: options.binary, written });
  }

  ping(): void {}

  close(): void {
    this.readyState = WebSocket.CLOSING;
  }

  terminate(): void {
    this.terminated = true;
    this.readyState = WebSocket.CLOSED;
  }
}

/** A relay between two fake sides whose credential lookups wait for `lookup`. */
function relayed(lookup: () => Promise<readonly string[]>) {
  const viewer = new FakeSocket();
  const app = new FakeSocket();
  new AppSocketRelay(viewer as never, app as never, {
    secrets: [],
    fresh: lookup,
    recheck: async () => undefined,
    log: { warn: () => {} } as unknown as FastifyBaseLogger,
    closed: () => {},
  });
  return { viewer, app };
}

/** Empty messages that fit under the high-water mark by their share alone. */
const fit = appSocketHighWater / appMessageOverhead;

/** Wait until `check` holds. */
async function until(check: () => boolean): Promise<void> {
  while (!check()) await delay(1);
}

test("empty app messages held for protection still count, so the app is paused at the mark and read again once they are written", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  let allow!: (secrets: readonly string[]) => void;
  const lookup = new Promise<readonly string[]>((resolve) => (allow = resolve));
  const { viewer, app } = relayed(() => lookup);
  for (let index = 0; index < fit; index++)
    app.emit("message", Buffer.alloc(0), false);
  assert.equal(app.isPaused, false);
  app.emit("message", Buffer.from([1]), true);
  assert.equal(app.isPaused, true);
  assert.equal(viewer.sent.length, 0);
  allow([]);
  await until(() => viewer.sent.length === fit + 1);
  assert.equal(viewer.sent.at(-1)!.binary, true);
  // Handed to the viewer's connection isn't written: the app stays paused until most of it is.
  assert.equal(app.isPaused, true);
  for (const { written } of viewer.sent.slice(0, fit / 2)) written();
  assert.equal(app.isPaused, true);
  for (const { written } of viewer.sent.slice(fit / 2)) written();
  assert.equal(app.isPaused, false);
});

test("empty viewer messages on their way to the app count too, so the viewer is paused at the mark and read again once they are written", (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const { viewer, app } = relayed(async () => []);
  for (let index = 0; index < fit; index++)
    viewer.emit("message", Buffer.alloc(0), false);
  assert.equal(viewer.isPaused, false);
  viewer.emit("message", Buffer.alloc(0), false);
  assert.equal(viewer.isPaused, true);
  assert.equal(app.sent.length, fit + 1);
  for (const { written } of app.sent) written();
  assert.equal(viewer.isPaused, false);
});

test("pings drop the side that stopped reading, not the side it held back", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const { viewer, app } = relayed(async () => []);
  for (let index = 0; index <= fit; index++)
    app.emit("message", Buffer.alloc(0), false);
  await until(() => viewer.sent.length === fit + 1);
  assert.equal(app.isPaused, true);
  // Neither side answers: the paused app can't, and the viewer doesn't.
  context.mock.timers.tick(2 * appSocketPingInterval);
  assert.equal(viewer.terminated, true);
  assert.equal(app.terminated, false);
});

test("a credential lookup that stalls fails after its time limit, and the next read starts a new lookup", async () => {
  const release = { id: "app", ownerId: "owner", liveDeployment: 1 };
  let started = 0;
  const reads = new FreshSecretReads(
    {
      read: () => {
        started++;
        return started === 1
          ? new Promise<readonly string[]>(() => {})
          : Promise.resolve(["fresh"]);
      },
    },
    20,
  );
  const stalled = reads.read(release);
  const waiting = reads.read(release);
  await assert.rejects(stalled, AppResponseBlockedError);
  assert.deepEqual(await waiting, ["fresh"]);
  assert.equal(started, 2);
});
