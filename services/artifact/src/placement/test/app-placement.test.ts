import { staticReleaseFixture } from "../../artifact/test/artifact-fixture.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ArtifactLifecycleService } from "../../artifact/service/artifact-lifecycle-service.js";
import { ArtifactLock } from "../../artifact/service/artifact-lock.js";
import { ArtifactLookup } from "../../artifact/service/artifact-lookup.js";
import {
  ada,
  file,
  MemoryArtifacts,
  MemoryBuilds,
  MemoryContent,
  MemoryDeployments,
  MemoryRevisions,
  owner,
} from "../../artifact/test/artifact-fixture.js";
import { AppCredentials } from "../../credential/service/app-credentials.js";
import {
  MemoryCredentialGrants,
  MemoryCredentialSecrets,
  MemoryReleaseStore,
  SimulatedCluster,
} from "../../credential/test/credential-fixture.js";
import { WorkloadReconciler } from "../../deployment/service/workload-reconciler.js";
import { DeploymentService } from "../../deployment/service/deployment-service.js";
import type { BuildJob } from "../../image/interface/build-runner.js";
import { BuildService } from "../../image/service/build-service.js";
import { RevisionService } from "../../revision/service/revision-service.js";
import type { AppTarget } from "../interface/app-target.js";
import { DeploymentTargets } from "../service/deployment-targets.js";
import { PlacedResources } from "../service/placed-resources.js";
import { DeploymentTargetError } from "../error/placement-errors.js";

const digest = "sha256:" + "d".repeat(64);

/** Distinct simulated clusters; the application still runs its normal build, release and reconciliation code. */
function plane(id: string) {
  const credentials = new MemoryCredentialSecrets();
  const cluster = new SimulatedCluster(credentials);
  const jobs: BuildJob[] = [];
  const reads: string[] = [];
  const published: string[] = [];
  const problems = { offline: false };
  const verify = async () => {
    if (problems.offline)
      throw new DeploymentTargetError("Fixture target offline");
  };
  const target: AppTarget = {
    id,
    label: id,
    verify,
    verifyIdentity: verify,
    validateSettings: verify,
    sourceUrl: "http://source." + id,
    pullHost: id + ".pull",
    pushHost: id + ".push",
    runner: {
      start: async (job) => {
        jobs.push(job);
      },
      progress: async () => ({ phase: "succeeded", digest, reason: null }),
      log: async () => id,
      remove: async () => {},
    },
    registry: {
      digest: async (repository, reference) => {
        reads.push(repository + "@" + reference);
        return digest;
      },
    },
    credentials,
    workloads: cluster,
    databases: {
      ensure: async (_id, password) => ({
        host: id,
        port: 5432,
        database: "app",
        user: "app",
        password,
      }),
      remove: async () => {},
    },
    capabilitySecrets: {
      read: async () => undefined,
      write: async () => "cap",
      remove: async () => {},
    },
    apiEndpoints: {
      apiUrl: "https://api." + id,
      tokenUrl: "https://tokens." + id,
    },
    upstream: (app) => "https://" + app + "." + id,
    ...(id === "local"
      ? {}
      : {
          staticOrigin: "https://site." + id,
          content: {
            publish: async (app, revision) => {
              published.push(app + "/" + revision);
              return "a".repeat(64);
            },
            sourceImage: async () => id + ".pull/source@" + digest,
          },
        }),
  };
  return { target, cluster, credentials, jobs, reads, published, problems };
}

function fixture() {
  let policy = "local";
  const selection = {
    read: async () => policy,
    save: async (id: string) => {
      policy = id;
    },
  };
  const home = plane("local");
  const remote = plane("remote");
  const targets = new DeploymentTargets(selection, home.target, remote.target);
  const artifacts = new MemoryArtifacts();
  const builds = new MemoryBuilds();
  const deployments = new MemoryDeployments();
  const revisions = new MemoryRevisions();
  const grants = new MemoryCredentialGrants();
  const lock = new ArtifactLock();
  const lookup = new ArtifactLookup(artifacts);
  const source = new MemoryContent().add(
    file("index.html"),
    file("Dockerfile"),
  );
  const resources = new PlacedResources(
    targets,
    artifacts,
    grants,
    lock,
    (target) =>
      new WorkloadReconciler(
        artifacts,
        deployments,
        target.workloads,
        target.databases,
        target.pullHost,
        {
          reconcile: async () => ({ secretNames: [], fingerprint: null }),
          remove: async () => {},
        },
        lock,
        grants,
        target.credentials,
      ),
  );
  const credentials = new AppCredentials(
    grants,
    resources.credentials,
    resources.observer,
    artifacts,
    deployments,
    resources,
    lookup,
    lock,
  );
  const builder = new BuildService(
    builds,
    deployments,
    source,
    home.target.runner,
    home.target.registry,
    lookup,
    lock,
    home.target,
    targets,
  );
  const deployer = new DeploymentService(
    deployments,
    builds,
    resources,
    resources.observer,
    lookup,
    lock,
    new MemoryReleaseStore(artifacts, deployments, grants),
    credentials,
    targets,
  );
  const releases = staticReleaseFixture(artifacts, revisions);
  const publisher = new RevisionService(
    releases,
    revisions,
    source,
    lookup,
    lock,
    targets,
  );
  const lifecycle = new ArtifactLifecycleService(
    artifacts,
    lookup,
    lock,
    resources,
  );
  return {
    targets,
    releases,
    artifacts,
    builds,
    deployments,
    builder,
    deployer,
    publisher,
    lifecycle,
    resources,
    home,
    remote,
    selection,
  };
}

test("local default and private/public static publications retain independent placement", async () => {
  const f = fixture();
  const input = { files: [file("index.html")] };
  for (const visibility of ["private", "public"] as const)
    f.artifacts.add("static", visibility, { visibility });
  const local = await f.publisher.publish(owner, ada, "private", input);
  assert.equal(local.targetId, "local");
  assert.equal(f.remote.published.length, 0);
  await f.targets.configure("remote", false);
  assert.equal(await f.selection.read(), "local");
  await f.targets.configure("remote", true);
  assert.equal(
    (await f.artifacts.getById({ ownerId: owner }, local.id))?.targetId,
    "local",
  );
  for (const visibility of ["private", "public"] as const) {
    const live = await f.publisher.publish(owner, ada, visibility, input);
    assert.equal(live.visibility, visibility);
    assert.equal(live.targetId, "remote");
    assert.ok(live.siteIndex);
    const rollback = await f.publisher.activate(owner, ada, visibility, 1, {});
    assert.equal(rollback.targetId, "remote");
    assert.equal(
      f.releases.history.get(live.id + "/" + rollback.release)?.targetId,
      "remote",
    );
    assert.equal(f.releases.history.get(local.id + "/1")?.targetId, "local");
    f.remote.problems.offline = true;
    await assert.rejects(
      f.publisher.publish(owner, ada, visibility, input),
      /offline/,
    );
    assert.equal(
      (await f.artifacts.getById({ ownerId: owner }, live.id))?.release,
      rollback.release,
    );
    f.remote.problems.offline = false;
  }
  await f.targets.configure("local", true);
  const retained = await f.lifecycle.stop(owner, ada, "public");
  assert.equal(retained.targetId, "remote");
  assert.equal(retained.visibility, "public");
  assert.throws(
    () =>
      new DeploymentTargets(f.selection, f.home.target, undefined).recorded(
        retained.targetId,
      ),
    /Restore/,
  );
});

test("private and public remote build, redeploy, stop, reconcile and delete use the recorded cluster after policy reset", async () => {
  const f = fixture();
  await f.targets.configure("remote", true);
  for (const visibility of ["private", "public"] as const) {
    const app = f.artifacts.add("dynamic", visibility, {
      targetId: "remote",
      visibility,
    });
    await f.builder.start(owner, ada, app.id, {
      files: [file("Dockerfile")],
      dockerfile: "Dockerfile",
      buildArgs: {},
    });
    await f.targets.configure("local", true);
    await f.builder.monitor();
    const job = f.remote.jobs.at(-1)!;
    assert.equal(job.sourceUrl, "");
    assert.ok(job.image.startsWith("remote.push/"));
    assert.ok(job.sourceImage?.includes("remote.pull/"));
    await assert.rejects(
      f.deployer.deploy(owner, ada, app.id, {}),
      /Build this app/,
    );
    await f.targets.configure("remote", true);
    const live = await f.deployer.deploy(owner, ada, app.id, {});
    const next = await f.deployer.deploy(owner, ada, app.id, {
      basedOn: live.release,
    });
    assert.equal(next.visibility, visibility);
    assert.equal(next.targetId, "remote");
    assert.ok(
      f.remote.cluster.applied.at(-1)!.image.startsWith("remote.pull/"),
    );
    assert.ok(f.remote.cluster.applied.at(-1)!.image.endsWith("@" + digest));
    await f.targets.configure("local", true);
    await f.lifecycle.stop(owner, ada, app.id);
    await f.lifecycle.start(owner, ada, app.id);
    await f.resources.reconcileAll();
    await f.resources.remove(next);
    await f.artifacts.delete({ ownerId: owner }, app.id);
    assert.ok(f.remote.cluster.stops.includes(app.id));
    await f.targets.configure("remote", true);
  }
  assert.deepEqual(
    [f.home.jobs, f.home.reads, f.home.cluster.applied, f.home.cluster.stops],
    [[], [], [], []],
  );
});

test("a stateless existing release moves on redeploy, drains the old pod and carries current grants; a disk stays put", async () => {
  const f = fixture();
  const input = {
    files: [file("Dockerfile")],
    dockerfile: "Dockerfile",
    buildArgs: {},
  };
  const app = f.artifacts.add("dynamic", "worker");
  const credential = {
    credentialId: randomUUID(),
    valueId: randomUUID(),
    version: 1,
    value: "fixture-value",
    env: "APP_TOKEN",
  };
  await f.builder.start(owner, ada, app.id, input);
  await f.builder.monitor();
  await f.deployer.deploy(owner, ada, app.id, {
    credentials: [credential],
    credentialGeneration: 0,
  });
  await f.targets.configure("remote", true);
  await f.builder.start(owner, ada, app.id, input);
  await f.builder.monitor();
  f.remote.problems.offline = true;
  await assert.rejects(f.deployer.deploy(owner, ada, app.id, {}), /offline/);
  assert.equal(f.home.cluster.pods[0]!.terminating, false);
  assert.equal(
    (await f.artifacts.getById({ ownerId: owner }, app.id))?.release,
    1,
  );
  f.remote.problems.offline = false;
  const moving = await f.deployer.deploy(owner, ada, app.id, {});
  assert.equal(moving.retiringTargetId, "local");
  assert.equal(
    (await f.resources.observer.heldCredentials(app.id)).get(app.id)?.length,
    1,
  );
  assert.equal(f.remote.cluster.pods.length, 0);
  f.home.cluster.settle();
  await f.resources.reconcileAll();
  assert.equal(
    f.remote.cluster.pods[0]?.environment.APP_TOKEN,
    credential.value,
  );
  assert.equal((await f.home.credentials.stored(app.id)).length, 0);
  assert.equal(
    (await f.artifacts.getById({ ownerId: owner }, app.id))?.retiringTargetId,
    null,
  );
  await f.deployer.deploy(owner, ada, app.id, { diskGi: 2 });
  await f.targets.configure("local", true);
  await f.builder.start(owner, ada, app.id, input);
  await f.builder.monitor();
  await assert.rejects(
    f.deployer.deploy(owner, ada, app.id, {}),
    /persistent data/,
  );
  assert.equal(
    (await f.artifacts.getById({ ownerId: owner }, app.id))?.targetId,
    "remote",
  );
});

test("an unrelated owner's offline target does not block local runtime and credential inventory", async () => {
  const f = fixture();
  f.artifacts.add("dynamic", "elsewhere", {
    ownerId: "remote-owner",
    targetId: "remote",
  });
  const local = f.artifacts.add("dynamic", "here", { targetId: "local" });
  f.remote.problems.offline = true;
  await f.resources.observer.runtimes(undefined, local.ownerId);
  await f.resources.observer.heldCredentials(undefined, local.ownerId);
  await f.resources.credentials.stored(undefined, local.ownerId);
  await assert.rejects(
    f.resources.observer.runtimes(undefined, "remote-owner"),
    /offline/,
  );
});
