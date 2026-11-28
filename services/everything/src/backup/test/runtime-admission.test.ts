import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { mkdtemp, readFile, appendFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RuntimeAdmission } from "../adapter/runtime-admission.js";

test("API and periodic admission drain native writes while Settings remains available", async () => {
  const root = await mkdtemp(join(tmpdir(), "runtime-admission-")),
    file = join(root, "writes"),
    gate = new RuntimeAdmission(),
    app = Fastify();
  let running!: () => void, finish!: () => void;
  const started = new Promise<void>((r) => (running = r)),
    sleeping = new Promise<void>((r) => (finish = r));
  gate.install(app);
  app.post("/write", async () => {
    running();
    await sleeping;
    await appendFile(file, "request\n");
    return { ok: true };
  });
  app.post("/v1/settings/backup/status", async () => ({ phase: "checking" }));
  try {
    const pending = app
      .inject({ method: "POST", url: "/write" })
      .then((r) => r.statusCode);
    await started;
    const scheduler = gate.periodic(async () => {
      await sleeping;
      await appendFile(file, "scheduled\n");
    });
    let drained = false;
    const parked = gate.park().then(() => (drained = true));
    assert.equal(
      (await app.inject({ method: "POST", url: "/write" })).statusCode,
      503,
    );
    assert.equal(
      (await app.inject({ method: "POST", url: "/v1/settings/backup/status" }))
        .statusCode,
      200,
    );
    await gate.periodic(async () => {
      throw Error("unexpected tick");
    });
    assert.equal(drained, false);
    finish();
    await Promise.all([pending, scheduler, parked]);
    assert.deepEqual((await readFile(file, "utf8")).trim().split("\n").sort(), [
      "request",
      "scheduled",
    ]);
    gate.unpark();
    await gate.periodic(() => appendFile(file, "after\n"));
    assert.equal(
      (await app.inject({ method: "POST", url: "/write" })).statusCode,
      200,
    );
  } finally {
    finish();
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
