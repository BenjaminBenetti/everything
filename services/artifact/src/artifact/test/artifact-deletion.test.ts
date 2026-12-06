import assert from "node:assert/strict";
import { test } from "node:test";
import {
  defaultDeploymentSettings,
  type ArtifactCapability,
} from "@everything/artifact-contracts";
import { AppNotPublishedError } from "../error/artifact-errors.js";
import type { Artifact } from "../model/artifact.js";
import { ArtifactLifecycleService } from "../service/artifact-lifecycle-service.js";
import { ArtifactLookup } from "../service/artifact-lookup.js";
import { ArtifactLock } from "../service/artifact-lock.js";
import { ArtifactService } from "../service/artifact-service.js";
import {
  ada,
  grace,
  owner,
  MemoryArtifacts,
  MemoryBuilds,
  MemoryDeployments,
  MemoryRetirement,
  MemoryRevisions,
} from "./artifact-fixture.js";

/** Deletion's cleanup steps, each recording what it saw and failing on request. */
function fixture() {
  const artifacts = new MemoryArtifacts();
  const deployments = new MemoryDeployments();
  const steps: { step: string; running: boolean; live: number | null }[] = [];
  const failing = new Set<string>();
  const lock = new ArtifactLock();
  const lookup = new ArtifactLookup(artifacts);
  const retirement = new MemoryRetirement(artifacts);
  /** Record the step with the app's stored state at that moment, then fail if asked to. */
  async function step(name: string, id: string) {
    const stored = await artifacts.getById({ ownerId: owner }, id);
    steps.push({
      step: name,
      running: stored?.running ?? false,
      live: stored?.liveDeployment ?? null,
    });
    if (failing.has(name)) throw new Error(`${name} failed`);
  }
  const service = new ArtifactService(
    artifacts,
    new MemoryRevisions(),
    new MemoryBuilds(),
    deployments,
    { runtimes: async () => new Map() },
    {
      builds: { cancel: (_owner, id) => step("cancel", id) },
      workloads: {
        withdraw: (app) => step("withdraw", app.id),
        remove: (app) => step("remove", app.id),
      },
      retirement,
    },
    lookup,
    lock,
    { artifact: "http://apps.test", publicApps: "http://public.apps.test" },
    { states: async () => new Map() },
  );
  const reconciled: Artifact[] = [];
  const lifecycle = new ArtifactLifecycleService(artifacts, lookup, lock, {
    async reconcile(app) {
      reconciled.push(app);
    },
  });
  /** A running dynamic app whose live deployment has these capabilities. */
  async function deployed(
    slug: string,
    capabilities: readonly ArtifactCapability[],
  ) {
    const app = artifacts.add("dynamic", slug, {
      release: 3,
      liveDeployment: 3,
      running: true,
      diskGi: 1,
    });
    await deployments.create(
      { ownerId: owner, artifactId: app.id },
      {
        ...defaultDeploymentSettings,
        release: 3,
        build: 1,
        imageDigest: `sha256:${"a".repeat(64)}`,
        author: ada,
        capabilities,
        database: true,
      },
    );
    return app;
  }
  return {
    artifacts,
    service,
    lifecycle,
    steps,
    failing,
    reconciled,
    deployed,
    retirement,
  };
}

test("a failed deletion of an app with Everything API access leaves it stopped and unpublished, never startable", async () => {
  const f = fixture();
  const app = await f.deployed("planner", ["everything-api"]);
  f.failing.add("remove");
  await assert.rejects(f.service.delete(owner, app.id, grace), {
    code: "APP_DELETION_INCOMPLETE",
    status: 503,
  });
  // The app was stopped and unpublished before anything was withdrawn or removed.
  assert.deepEqual(
    f.steps.map(({ step, running, live }) => [step, running, live]),
    [
      ["withdraw", false, null],
      ["cancel", false, null],
      ["remove", false, null],
    ],
  );
  const stored = await f.artifacts.getById({ ownerId: owner }, app.id);
  assert.ok(stored);
  // The release number, disk, and the record stay for the cleanup to find; the deleter is recorded.
  assert.deepEqual(
    [stored.running, stored.liveDeployment, stored.release, stored.diskGi],
    [false, null, 3, 1],
  );
  assert.deepEqual(stored.updatedBy, grace);
  // Start refuses an unpublished app, so nothing reconciles it back to running.
  await assert.rejects(
    f.lifecycle.start(owner, ada, app.id),
    AppNotPublishedError,
  );
  assert.deepEqual(f.reconciled, []);
  // Deleting again finishes the job; the already retired record isn't written again.
  f.failing.clear();
  f.steps.length = 0;
  await f.service.delete(owner, app.id, grace, true);
  assert.deepEqual(
    f.steps.map(({ step }) => step),
    ["withdraw", "cancel", "remove"],
  );
  assert.equal(
    await f.artifacts.getById({ ownerId: owner }, app.id),
    undefined,
  );
});

test("a deletion refused before anything changed reports the original failure and changes nothing", async () => {
  const f = fixture();
  const plain = await f.deployed("plain", []);
  f.failing.add("withdraw");
  await assert.rejects(f.service.delete(owner, plain.id, grace), {
    message: "withdraw failed",
  });
  const stored = await f.artifacts.getById({ ownerId: owner }, plain.id);
  assert.deepEqual([stored?.running, stored?.liveDeployment], [true, 3]);
  // A manual deletion of a running app is refused before any step.
  f.steps.length = 0;
  const api = await f.deployed("api", ["everything-api"]);
  await assert.rejects(f.service.delete(owner, api.id, grace, true), {
    code: "APP_MUST_BE_STOPPED",
  });
  assert.deepEqual(f.steps, []);
  const untouched = await f.artifacts.getById({ ownerId: owner }, api.id);
  assert.deepEqual([untouched?.running, untouched?.liveDeployment], [true, 3]);
});

test("a later failure in an ordinary deletion says it is incomplete, and only apps with Everything API access are unpublished first", async () => {
  const f = fixture();
  const plain = await f.deployed("plain", ["api-key"]);
  f.failing.add("cancel");
  await assert.rejects(f.service.delete(owner, plain.id, grace), {
    code: "APP_DELETION_INCOMPLETE",
  });
  const stored = await f.artifacts.getById({ ownerId: owner }, plain.id);
  assert.deepEqual([stored?.running, stored?.liveDeployment], [true, 3]);
  // Static, never-deployed, and stopped apps delete as before.
  f.failing.clear();
  const site = f.artifacts.add("static", "site", { liveRevision: 1 });
  const draft = f.artifacts.add("dynamic", "draft");
  const stopped = await f.deployed("stopped", ["everything-api"]);
  await f.lifecycle.stop(owner, ada, stopped.id);
  f.steps.length = 0;
  for (const app of [site, draft, stopped]) {
    await f.service.delete(owner, app.id, grace);
    assert.equal(
      await f.artifacts.getById({ ownerId: owner }, app.id),
      undefined,
    );
  }
  assert.equal(f.steps.filter(({ step }) => step === "remove").length, 3);
});

test("once scoped app clients are adopted, a deletion records itself as it retires the app, so any later failure leaves it incomplete", async () => {
  const f = fixture();
  f.retirement.adopted = true;
  // An app without Everything API access keeps its live release, but its deletion is recorded.
  const plain = await f.deployed("plain", []);
  f.failing.add("withdraw");
  await assert.rejects(f.service.delete(owner, plain.id, grace), {
    code: "APP_DELETION_INCOMPLETE",
  });
  assert.deepEqual(f.retirement.deletions, [plain.id]);
  const stored = await f.artifacts.getById({ ownerId: owner }, plain.id);
  assert.deepEqual([stored?.running, stored?.liveDeployment], [true, 3]);
  // A retirement that fails changes nothing and reports its own failure.
  f.failing.clear();
  f.steps.length = 0;
  f.retirement.failing = true;
  const api = await f.deployed("api", ["everything-api"]);
  await assert.rejects(f.service.delete(owner, api.id, grace), {
    message: "retirement failed",
  });
  assert.deepEqual(f.steps, []);
  const untouched = await f.artifacts.getById({ ownerId: owner }, api.id);
  assert.deepEqual([untouched?.running, untouched?.liveDeployment], [true, 3]);
  // Deleting again finishes both.
  f.retirement.failing = false;
  for (const app of [plain, api]) {
    await f.service.delete(owner, app.id, grace);
    assert.equal(
      await f.artifacts.getById({ ownerId: owner }, app.id),
      undefined,
    );
  }
});
