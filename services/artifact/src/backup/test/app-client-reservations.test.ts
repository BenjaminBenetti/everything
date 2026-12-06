import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  readReservations,
  serveAppClientReservations,
} from "../adapter/app-client-reservations.js";
import { PostgresAppApiClientBindingRepository } from "../../capability/repository/postgres-app-api-client-binding-repository.js";
import { AppApiActivation } from "../../capability/service/app-api-activation.js";
import {
  Answer,
  migratedDatabase,
  skip,
} from "../../capability/test/database-fixture.js";

/** POST or GET `path` on the socket; the status and body. */
function ask(
  socket: string,
  method: string,
  path: string,
  body = "",
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: socket,
        method,
        path,
        headers: { "content-length": String(Buffer.byteLength(body)) },
      },
      (res) => {
        let text = "";
        res.on("data", (part: Buffer) => (text += part));
        res.on("end", () => resolve({ status: res.statusCode!, body: text }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

test(
  "the realm owner reads every app client reservation, read-only and only through its fixed socket operation",
  { skip },
  async (context) => {
    const { source, records } = await migratedDatabase(context);
    const dir = await mkdtemp(join(tmpdir(), "reservations-"));
    context.after(() => rm(dir, { recursive: true, force: true }));
    const socket = join(dir, "private", "reservations.sock");
    const previous = process.umask(0o077);
    const server = await serveAppClientReservations(source, socket);
    process.umask(previous);
    context.after(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    assert.equal((await stat(join(dir, "private"))).mode & 0o777, 0o700);
    // Before adoption: nothing reserved, and the table isn't created by asking.
    assert.deepEqual(
      JSON.parse((await ask(socket, "POST", "/reservations")).body),
      {
        adopted: false,
        reservations: [],
      },
    );
    const activation = new AppApiActivation(
      source,
      new Answer(true),
      new Answer(true),
      new Answer(true),
      new Answer(true),
    );
    assert.equal(await activation.activated(), false);
    await activation.requireIssuance();
    const bindings = new PostgresAppApiClientBindingRepository(source);
    const pending = await records.app("alice");
    const active = await records.app("bob");
    const deleting = await records.app("alice");
    const pendingId = randomUUID(),
      activeId = randomUUID();
    await bindings.reserve(pending, pendingId);
    await bindings.reserve(active, activeId);
    await bindings.pin(active, 1, "subject-b");
    await bindings.activate(active, 1);
    await bindings.markDeleting(deleting);
    const expected = [
      {
        keycloakId: pendingId,
        appId: pending.artifactId,
        ownerId: "alice",
        state: "pending",
      },
      {
        keycloakId: activeId,
        appId: active.artifactId,
        ownerId: "bob",
        state: "active",
      },
      {
        keycloakId: null,
        appId: deleting.artifactId,
        ownerId: "alice",
        state: "deleting",
      },
    ].sort((a, b) => a.appId.localeCompare(b.appId));
    const answer = await ask(socket, "POST", "/reservations");
    assert.equal(answer.status, 200);
    // Never a subject, secret, or anything but the reservation itself.
    assert.deepEqual(JSON.parse(answer.body), {
      adopted: true,
      reservations: expected,
    });
    assert.ok(!answer.body.includes("subject-b"));
    // One fixed operation: no other method or path, and no input.
    assert.equal((await ask(socket, "GET", "/reservations")).status, 404);
    assert.equal((await ask(socket, "POST", "/reservations/x")).status, 404);
    assert.equal((await ask(socket, "POST", "/")).status, 404);
    assert.equal(
      (await ask(socket, "POST", "/reservations", '{"owner":"alice"}')).status,
      409,
    );
    // While a restore's catalog holds the table, the read gives up instead of waiting for it.
    const holder = await (async () => {
      const url = new URL(process.env.ARTIFACT_TEST_DATABASE_URL!);
      const { default: pg } = await import("pg");
      const client = new pg.Client({
        host: url.hostname,
        port: Number(url.port || "5432"),
        user: decodeURIComponent(url.username),
        database: (
          (await source.query("SELECT current_database() AS d")) as {
            d: string;
          }[]
        )[0]!.d,
        password: process.env.ARTIFACT_TEST_DATABASE_PASSWORD ?? "",
      });
      await client.connect();
      return client;
    })();
    await holder.query("BEGIN");
    await holder.query(
      "LOCK TABLE public.app_api_client_bindings IN ACCESS EXCLUSIVE MODE",
    );
    const started = Date.now();
    assert.equal((await ask(socket, "POST", "/reservations")).status, 409);
    assert.ok(Date.now() - started < 9000);
    await holder.query("ROLLBACK");
    await holder.end();
    // The read never writes: its transaction is read-only.
    assert.deepEqual(await readReservations(source), {
      adopted: true,
      reservations: expected,
    });
  },
);
