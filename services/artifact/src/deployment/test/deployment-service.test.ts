import { ArtifactLifecycleService } from "../../artifact/service/artifact-lifecycle-service.js";
import { ThreadResetPermission } from "../../artifact/service/thread-reset-permission.js";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { artifactLimits } from "@everything/artifact-contracts";
import { errorHandler } from "@everything/errors/fastify";
import Fastify from "fastify";
import { representDetails } from "../../artifact/presenter/artifact-presenter.js";
import { strictRequestValidation } from "../../http/config/request-validation.js";
import { deploymentController } from "../controller/deployment-controller.js";
import { ArtifactLock } from "../../artifact/service/artifact-lock.js";
import { ArtifactLookup } from "../../artifact/service/artifact-lookup.js";
import {
  ada,
  grace,
  file,
  MemoryArtifacts,
  MemoryBuilds,
  MemoryDeployments,
  owner,
} from "../../artifact/test/artifact-fixture.js";
import type { Artifact } from "../../artifact/model/artifact.js";
import { effectiveDeploymentCapabilities } from "../model/deployment.js";
import { DeploymentService } from "../service/deployment-service.js";
import {
  MemoryCredentialGrants,
  MemoryReleaseStore,
} from "../../credential/test/credential-fixture.js";

const digest = `sha256:${"a".repeat(64)}`;

/** A deployment service over in-memory storage that records reconciled artifacts. */
async function fixture() {
  const artifacts = new MemoryArtifacts();
  const builds = new MemoryBuilds();
  const deployments = new MemoryDeployments();
  const reconciled: Artifact[] = [];
  const grants = new MemoryCredentialGrants();
  const releases = new MemoryReleaseStore(artifacts, deployments, grants);
  const lock = new ArtifactLock();
  const app = artifacts.add("dynamic", "app");
  const scope = { ownerId: owner, artifactId: app.id };
  const build = await builds.create(scope, {
    number: 1,
    author: ada,
    dockerfile: "Dockerfile",
    buildArgs: {},
    files: [file("Dockerfile")],
    totalSize: 10,
    sourceTokenHash: "token",
  });
  await builds.record(scope, build.id, {
    status: "succeeded",
    imageDigest: digest,
  });
  const service = new DeploymentService(
    deployments,
    builds,
    { reconcile: async (artifact: Artifact) => void reconciled.push(artifact) },
    { logs: async () => "output" },
    new ArtifactLookup(artifacts),
    lock,
    releases,
    {
      current: async () => [],
      store: async () => assert.fail("no credentials were requested"),
      discardUngranted: async () => {},
      redact: async (_artifact, text) => text,
    },
  );
  const lifecycle = new ArtifactLifecycleService(
    artifacts,
    new ArtifactLookup(artifacts),
    lock,
    { reconcile: async (app) => void reconciled.push(app) },
  );
  return {
    app,
    artifacts,
    builds,
    deployments,
    reconciled,
    releases,
    scope,
    service,
    lifecycle,
    lock,
  };
}

test("a first deployment uses the defaults, runs the latest successful build, and is reconciled", async () => {
  const { deployments, reconciled, scope, service } = await fixture();
  const deployed = await service.deploy(owner, ada, "app", {});
  assert.equal(deployed.release, 1);
  assert.equal(deployed.liveDeployment, 1);
  assert.equal(deployed.running, true);
  const deployment = await deployments.findByRelease(scope, 1);
  assert.equal(deployment?.build, 1);
  assert.equal(deployment?.imageDigest, digest);
  assert.equal(deployment?.port, 8080);
  assert.equal(deployment?.memoryRequestMi, 128);
  assert.equal(deployment?.memoryLimitMi, 512);
  assert.equal(deployment?.cpuRequestMilli, 50);
  assert.equal(deployment?.cpuLimitMilli, 1000);
  assert.equal(deployment?.database, false);
  assert.deepEqual(deployment?.capabilities, []);
  assert.equal(deployment?.diskGi, null);
  assert.equal(reconciled.length, 1);
});

test("each memory setting can first be supplied alone, including equality and the bounds", async () => {
  for (const [input, expected] of [
    [{ memoryRequestMi: 1 }, [1, 512]],
    [{ memoryRequestMi: 512 }, [512, 512]],
    [{ memoryLimitMi: 128 }, [128, 128]],
    [
      { memoryLimitMi: artifactLimits.memoryMi },
      [128, artifactLimits.memoryMi],
    ],
  ] as const) {
    const { service, deployments, scope } = await fixture();
    await service.deploy(owner, ada, "app", input);
    const first = await deployments.findByRelease(scope, 1);
    assert.deepEqual([first?.memoryRequestMi, first?.memoryLimitMi], expected);
  }
});

test("CPU settings accept partial first deployments, equality and both bounds", async () => {
  for (const [input, expected] of [
    [{ cpuRequestMilli: 1 }, [1, 1000]],
    [{ cpuRequestMilli: 1000 }, [1000, 1000]],
    [{ cpuLimitMilli: 50 }, [50, 50]],
    [{ cpuLimitMilli: 64000 }, [50, 64000]],
    [{ cpuRequestMilli: 1, cpuLimitMilli: 1 }, [1, 1]],
    [{ cpuRequestMilli: 64000, cpuLimitMilli: 64000 }, [64000, 64000]],
  ] as const) {
    const { service, deployments, scope } = await fixture();
    await service.deploy(owner, ada, "app", input);
    const first = await deployments.findByRelease(scope, 1);
    assert.deepEqual([first?.cpuRequestMilli, first?.cpuLimitMilli], expected);
  }
});

/** Both boundaries must reject malformed counts before the app changes. */
const resourceFields = [
  ["memoryRequestMi", artifactLimits.memoryMi, "INVALID_DEPLOYMENT_MEMORY"],
  ["memoryLimitMi", artifactLimits.memoryMi, "INVALID_DEPLOYMENT_MEMORY"],
  ["cpuRequestMilli", artifactLimits.cpuMilli, "INVALID_DEPLOYMENT_CPU"],
  ["cpuLimitMilli", artifactLimits.cpuMilli, "INVALID_DEPLOYMENT_CPU"],
] as const;

test("invalid resources never commit, prune, or reconcile a release", async (t) => {
  const { service, releases, deployments, reconciled } = await fixture();
  const commit = t.mock.method(releases, "commit");
  const prune = t.mock.method(deployments, "prune");
  for (const [field, maximum, code] of resourceFields) {
    for (const value of [
      null,
      true,
      "256",
      "1Gi",
      "50m",
      [50],
      {},
      0,
      -1,
      1.5,
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      maximum + 1,
    ])
      await assert.rejects(
        service.deploy(owner, ada, "app", { [field]: value }),
        { code, status: 400, message: new RegExp(field) },
      );
  }
  for (const input of [
    { memoryRequestMi: 513 },
    { memoryLimitMi: 127 },
    { memoryRequestMi: 257, memoryLimitMi: 256 },
  ])
    await assert.rejects(service.deploy(owner, ada, "app", input), {
      code: "INVALID_DEPLOYMENT_MEMORY",
      status: 400,
    });
  for (const input of [
    { cpuRequestMilli: 1001 },
    { cpuLimitMilli: 49 },
    { cpuRequestMilli: 501, cpuLimitMilli: 500 },
  ])
    await assert.rejects(service.deploy(owner, ada, "app", input), {
      code: "INVALID_DEPLOYMENT_CPU",
      status: 400,
    });
  assert.equal(commit.mock.callCount(), 0);
  assert.equal(prune.mock.callCount(), 0);
  assert.deepEqual(reconciled, []);
});

test("queued CPU changes check the new live request under the app lock", async () => {
  const { service, deployments, reconciled } = await fixture();
  // The second change would fit the initial request of 50, but the first raises it to 250.
  await Promise.all([
    service.deploy(owner, ada, "app", { cpuRequestMilli: 250 }),
    assert.rejects(service.deploy(owner, ada, "app", { cpuLimitMilli: 200 }), {
      code: "INVALID_DEPLOYMENT_CPU",
      message: /cpuRequestMilli.*250.*cpuLimitMilli.*200/,
    }),
  ]);
  await assert.rejects(
    service.deploy(owner, ada, "app", { cpuLimitMilli: 200, basedOn: 0 }),
    { code: "RELEASE_CONFLICT" },
  );
  await assert.rejects(
    service.deploy("another", ada, "app", { cpuLimitMilli: 200 }),
    { code: "ARTIFACT_NOT_FOUND" },
  );
  assert.equal(reconciled.length, 1);
  assert.equal(deployments.records.length, 1);
});

/** Exercise the real deployment schema and service together, including the app details response. */
async function deploymentApi(t: TestContext) {
  const { service, artifacts, deployments, reconciled } = await fixture();
  const api = Fastify({ ajv: strictRequestValidation });
  t.after(() => api.close());
  api.setErrorHandler(errorHandler);
  await deploymentController(api, service, {
    /** Render the selected release using the same projection as get_app. */
    async details(ownerId, id) {
      const app = await new ArtifactLookup(artifacts).resolve(ownerId, id);
      const deployment = await deployments.findByRelease(
        { ownerId, artifactId: id },
        app.release,
      );
      return representDetails(
        app,
        { deployment, revisions: [], builds: [] },
        undefined,
        { artifact: "http://apps.test", publicApps: "http://public.test" },
        undefined,
      );
    },
  });
  const deploy = (payload: object) =>
    api.inject({
      method: "POST",
      url: "/owners/owner/artifacts/app/deployments",
      payload,
      headers: {
        "x-everything-actor-id": ada.id,
        "x-everything-actor-name": ada.name,
      },
    });
  return { deploy, deployments, reconciled };
}

test("a teammate deploys thread resets through the capability list alone", async (t) => {
  const { deploy, deployments, reconciled } = await deploymentApi(t);
  const capabilities = ["everything-api", "api-key", "teammate-thread-reset"];
  for (const injected of [
    { allowed: true },
    { threadResetAllowed: true },
    { thread_reset_allowed: true },
    { threadResetPermission: "allowed" },
  ])
    assert.equal((await deploy({ capabilities, ...injected })).statusCode, 400);
  assert.equal(deployments.records.length, 0);
  assert.equal(reconciled.length, 0);
  const response = await deploy({ capabilities });
  assert.equal(response.statusCode, 200);
  const app = response.json();
  assert.deepEqual(app.capabilities, capabilities);
  assert.deepEqual(app.deployment.capabilities, capabilities);
  assert.doesNotMatch(
    response.body,
    /threadResetPermission|threadResetAllowed|thread_reset_allowed/,
  );
  assert.deepEqual(deployments.records[0]?.capabilities, capabilities);
  assert.deepEqual(deployments.records[0]?.author, ada);
});

test("the deployment API rejects malformed resources and returns effective numbers on every release", async (t) => {
  const { deploy, deployments, reconciled } = await deploymentApi(t);
  for (const [field, maximum, code] of resourceFields) {
    for (const value of [
      "256",
      "100m",
      [50],
      {},
      true,
      null,
      0,
      -1,
      1.5,
      maximum + 1,
    ]) {
      const response = await deploy({ [field]: value });
      assert.equal(response.statusCode, 400);
      assert.equal(response.json().code, code);
      assert.match(response.json().message, new RegExp(field));
    }
  }
  assert.equal((await deploy({ cpuLimit: 2 })).statusCode, 400);
  assert.equal((await deploy({ cpuLimitMilli: 49 })).statusCode, 400);
  assert.equal(
    (await deploy({ cpuRequestMilli: 501, cpuLimitMilli: 500 })).statusCode,
    400,
  );
  assert.equal(reconciled.length, 0);
  assert.equal(deployments.records.length, 0);
  for (const [payload, expected] of [
    [{}, [128, 512, 50, 1000]],
    [
      {
        memoryRequestMi: 601,
        memoryLimitMi: 1234,
        cpuRequestMilli: 300,
        cpuLimitMilli: 1500,
      },
      [601, 1234, 300, 1500],
    ],
    [{ memoryLimitMi: 601 }, [601, 601, 300, 1500]],
    [{ cpuLimitMilli: 300 }, [601, 601, 300, 300]],
    [{ cpuRequestMilli: 10 }, [601, 601, 10, 300]],
    [{ cpuLimitMilli: 2500 }, [601, 601, 10, 2500]],
    [{ cpuRequestMilli: 2500 }, [601, 601, 2500, 2500]],
  ] as const) {
    const response = await deploy(payload);
    assert.equal(response.statusCode, 200);
    const { deployment } = response.json();
    assert.deepEqual(
      [
        deployment.memoryRequestMi,
        deployment.memoryLimitMi,
        deployment.cpuRequestMilli,
        deployment.cpuLimitMilli,
      ],
      expected,
    );
    assert.equal("imageDigest" in deployment, false);
  }
  const conflict = await deploy({ memoryLimitMi: 600 });
  assert.equal(conflict.statusCode, 400);
  assert.match(
    conflict.json().message,
    /memoryRequestMi.*601.*memoryLimitMi.*600/,
  );
  const cpuConflict = await deploy({ cpuLimitMilli: 2499 });
  assert.equal(cpuConflict.statusCode, 400);
  assert.match(
    cpuConflict.json().message,
    /cpuRequestMilli.*2500.*cpuLimitMilli.*2499/,
  );
  assert.equal(reconciled.length, 7);
  assert.equal(deployments.records.length, 7);
});

test("later deployments keep omitted settings and replace given ones", async () => {
  const { deployments, scope, service } = await fixture();
  await service.deploy(owner, ada, "app", {
    port: 3000,
    env: { MODE: "demo" },
    database: true,
    capabilities: ["everything-api"],
    diskGi: 2,
    healthPath: "/health",
  });
  await service.deploy(owner, ada, "app", {
    env: { MODE: "live" },
    healthPath: null,
  });
  const second = await deployments.findByRelease(scope, 2);
  assert.equal(second?.port, 3000);
  assert.deepEqual(second?.env, { MODE: "live" });
  assert.equal(second?.database, true);
  assert.deepEqual(second?.capabilities, ["everything-api"]);
  assert.equal(second?.diskGi, 2);
  assert.equal(second?.healthPath, null);
  await service.deploy(owner, ada, "app", { capabilities: [] });
  assert.deepEqual(
    (await deployments.findByRelease(scope, 3))?.capabilities,
    [],
  );
});

test("a thread reset request needs API access and follows whole-list replacement", async () => {
  const { deployments, reconciled, service } = await fixture();
  const both = ["api-key", "everything-api"] as const;
  const requested = [...both, "teammate-thread-reset"] as const;
  await service.deploy(owner, ada, "app", { capabilities: both });
  await service.deploy(owner, ada, "app", {});
  await service.deploy(owner, ada, "app", { capabilities: requested });
  await service.deploy(owner, ada, "app", {});
  for (const capabilities of [
    ["teammate-thread-reset"],
    ["api-key", "teammate-thread-reset"],
    ["everything-api", "teammate-thread-reset", "teammate-thread-reset"],
  ] as const)
    await assert.rejects(service.deploy(owner, ada, "app", { capabilities }), {
      code: "INVALID_DEPLOYMENT_CAPABILITIES",
    });
  await service.deploy(owner, ada, "app", { capabilities: both });
  assert.equal(reconciled.length, 5);
  assert.deepEqual(
    deployments.records.map((d) => d.capabilities),
    [both, both, requested, requested, both],
  );
});

test("only previously enabled resets carry forward when a teammate changes another setting", async () => {
  const api = ["api-key", "everything-api"] as const;
  const pair = [...api, "teammate-thread-reset"] as const;
  for (const enabled of [true, false, undefined]) {
    const { service, deployments, scope } = await fixture();
    const current = effectiveDeploymentCapabilities(pair, enabled);
    await service.deploy(owner, ada, "app", { capabilities: current });
    await service.deploy(owner, grace, "app", { memoryLimitMi: 768 });
    assert.deepEqual(
      (await deployments.findByRelease(scope, 2))?.capabilities,
      enabled ? pair : api,
    );
    await service.deploy(owner, grace, "app", { capabilities: pair });
    assert.deepEqual(
      (await deployments.findByRelease(scope, 3))?.capabilities,
      pair,
    );
  }
  assert.throws(
    () => effectiveDeploymentCapabilities(api, true),
    /Invalid stored app capabilities/,
  );
  assert.throws(
    () => effectiveDeploymentCapabilities(["teammate-thread-reset"], true),
    /Invalid stored app capabilities/,
  );
});

test("teammates can deploy, retain, remove and restore resets on the running release", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { artifacts, deployments, lifecycle, lock, scope, service } =
    await fixture();
  const api = ["everything-api", "api-key"] as const;
  const capabilities = [...api, "teammate-thread-reset"] as const;
  const client = {
    kind: "scoped",
    subject: "account",
    issuedAt: Math.floor(Date.now() / 1000),
  } as const;
  let ready = false;
  let active = true;
  const permission = new ThreadResetPermission(
    artifacts,
    deployments,
    { currentClient: async () => active },
    { isReleaseRunning: async () => ready },
    lock,
  );
  const check = () => permission.allowed(scope, client);
  const summary = async () => {
    const app = (await artifacts.getById(
      { ownerId: owner },
      scope.artifactId,
    ))!;
    const deployment = await deployments.findByRelease(scope, app.release);
    return representDetails(
      app,
      { deployment, revisions: [], builds: [] },
      undefined,
      { artifact: "http://apps.test", publicApps: "http://public.test" },
      undefined,
    );
  };
  assert.equal(await check(), false);
  await service.deploy(owner, ada, "app", { capabilities, database: true });
  assert.deepEqual((await summary()).capabilities, capabilities);
  assert.equal(await check(), false);
  ready = true;
  assert.equal(await check(), true);
  assert.equal(await check(), true);
  assert.equal(
    await permission.allowed(scope, {
      ...client,
      issuedAt: client.issuedAt - 1,
    }),
    false,
  );
  assert.equal(
    await permission.allowed({ ...scope, ownerId: "another" }, client),
    false,
  );
  const other = artifacts.add("dynamic", "other", {
    release: 1,
    liveDeployment: 1,
    running: true,
  });
  const site = artifacts.add("static", "site", { release: 1, liveRevision: 1 });
  for (const artifactId of [site.id, other.id])
    assert.equal(
      await permission.allowed({ ...scope, artifactId }, client),
      false,
    );

  active = false;
  assert.equal(await check(), false);
  active = true;
  await lifecycle.stop(owner, ada, "app");
  assert.equal(await check(), false);
  assert.deepEqual((await summary()).capabilities, capabilities);
  await lifecycle.start(owner, ada, "app");
  assert.equal(await check(), true);
  await service.deploy(owner, grace, "app", { port: 3000 });
  assert.equal((await summary()).database, true);
  assert.deepEqual((await summary()).deployment?.capabilities, capabilities);
  assert.equal(await check(), true);

  // The same issued token loses access as soon as the new list replaces the old one.
  await service.deploy(owner, grace, "app", { capabilities: api });
  assert.equal(await check(), false);
  await artifacts.update({ ownerId: owner }, scope.artifactId, {
    title: "Updated",
    updatedBy: ada,
  });
  await artifacts.setVisibility(
    { ownerId: owner },
    scope.artifactId,
    "public",
    { id: owner, name: "You" },
  );
  assert.equal(await check(), false);
  assert.equal((await summary()).visibility, "public");
  assert.deepEqual((await summary()).capabilities, api);
  await service.deploy(owner, ada, "app", { capabilities: [] });
  assert.equal(await check(), false);
  await service.deploy(owner, ada, "app", {});
  assert.deepEqual((await summary()).capabilities, []);
  assert.equal(await check(), false);

  // A new release still requires a token issued at or after its deployment.
  t.mock.timers.tick(1000);
  await service.deploy(owner, grace, "app", { capabilities });
  assert.equal(await check(), false);
  assert.equal(
    await permission.allowed(scope, {
      ...client,
      issuedAt: client.issuedAt + 1,
    }),
    true,
  );
});

test(
  "a reset rechecks its release after a concurrent capability removal, stop or redeploy",
  { timeout: 5000 },
  async () => {
    for (const change of ["remove", "stop", "deploy"]) {
      const { artifacts, deployments, lifecycle, lock, scope, service } =
        await fixture();
      await service.deploy(owner, ada, "app", {
        capabilities: ["everything-api", "teammate-thread-reset"],
      });
      const permission = new ThreadResetPermission(
        artifacts,
        deployments,
        { currentClient: async () => true },
        {
          /** A deployment or stop can complete during the runtime lookup. */
          async isReleaseRunning(_id, release) {
            assert.equal(release, 1);
            if (change === "remove")
              await service.deploy(owner, grace, "app", {
                capabilities: ["everything-api"],
              });
            else if (change === "stop") await lifecycle.stop(owner, ada, "app");
            else await service.deploy(owner, ada, "app", {});
            return true;
          },
        },
        lock,
      );
      assert.equal(
        await permission.allowed(scope, {
          kind: "scoped",
          subject: "account",
          issuedAt: Math.floor(Date.now() / 1000),
        }),
        false,
        change,
      );
    }
  },
);

test("a superseded deployment cannot authorize a reset or pass its capabilities to another release", async () => {
  const { app, artifacts, deployments, lock, scope, service } = await fixture();
  await service.deploy(owner, ada, "app", {
    capabilities: ["everything-api", "teammate-thread-reset"],
  });
  await service.deploy(owner, grace, "app", {
    capabilities: ["everything-api"],
  });
  // An inconsistent pointer must never resurrect the older release's reset access.
  await artifacts.update({ ownerId: owner }, app.id, {
    liveDeployment: 1,
    updatedBy: ada,
  });
  const permission = new ThreadResetPermission(
    artifacts,
    deployments,
    { currentClient: async () => true },
    { isReleaseRunning: async () => true },
    lock,
  );
  assert.equal(
    await permission.allowed(scope, {
      kind: "mapped",
      subject: "account",
      issuedAt: Math.floor(Date.now() / 1000),
    }),
    false,
  );
  await assert.rejects(
    service.deploy(owner, grace, "app", { port: 3000 }),
    /live deployment does not match/,
  );
  assert.equal(deployments.records.length, 2);
});

test("after a deletion unpublished an app, a deploy that omits capabilities doesn't give its Everything API access back", async () => {
  const { artifacts, app, deployments, scope, service } = await fixture();
  await service.deploy(owner, ada, "app", {
    capabilities: ["everything-api", "teammate-thread-reset"],
    database: true,
    diskGi: 1,
  });
  // A deletion stops and unpublishes the app first, keeping its release number, then fails.
  await artifacts.update({ ownerId: owner }, app.id, {
    running: false,
    liveDeployment: null,
    updatedBy: ada,
  });
  await service.deploy(owner, ada, "app", {});
  const next = await deployments.findByRelease(scope, 2);
  assert.deepEqual(next?.capabilities, []);
  // Only a deploy that asks for the access again gives it.
  await service.deploy(owner, ada, "app", { capabilities: ["everything-api"] });
  assert.deepEqual((await deployments.findByRelease(scope, 3))?.capabilities, [
    "everything-api",
  ]);
});

test("a disk keeps the size it was created with", async () => {
  const { artifacts, app, service } = await fixture();
  await service.deploy(owner, ada, "app", { diskGi: 2 });
  await assert.rejects(service.deploy(owner, ada, "app", { diskGi: 5 }), {
    code: "DISK_SIZE_FIXED",
  });
  const withoutDisk = await service.deploy(owner, ada, "app", { diskGi: null });
  assert.equal(withoutDisk.diskGi, 2);
  assert.equal(
    (await artifacts.getById({ ownerId: owner }, app.id))?.diskGi,
    2,
  );
});

test("deployments refuse reserved variables, unfinished builds, and stale releases", async () => {
  const { service } = await fixture();
  for (const name of [
    "EVERYTHING_API_URL",
    "EVERYTHING_CLIENT_ID",
    "EVERYTHING_CLIENT_SECRET",
    "EVERYTHING_TOKEN_URL",
    "APP_API_KEY",
  ])
    await assert.rejects(
      service.deploy(owner, ada, "app", { env: { [name]: "override" } }),
      { code: "RESERVED_VARIABLE" },
    );
  await assert.rejects(
    service.deploy(owner, ada, "app", { env: { PORT: "1" } }),
    {
      code: "RESERVED_VARIABLE",
    },
  );
  await assert.rejects(service.deploy(owner, ada, "app", { build: 7 }), {
    code: "BUILD_NOT_READY",
  });
  await service.deploy(owner, ada, "app", {});
  await assert.rejects(service.deploy(owner, ada, "app", { basedOn: 0 }), {
    code: "RELEASE_CONFLICT",
  });
});

test("stopping keeps the deployment and reconciles the artifact as stopped", async () => {
  const { reconciled, service, lifecycle } = await fixture();
  await service.deploy(owner, ada, "app", {});
  const stopped = await lifecycle.stop(owner, ada, "app");
  assert.equal(stopped.running, false);
  assert.equal(stopped.liveDeployment, 1);
  assert.equal(reconciled.at(-1)?.running, false);
});

test("static artifacts cannot be deployed", async () => {
  const { artifacts, service } = await fixture();
  artifacts.add("static", "site");
  await assert.rejects(service.deploy(owner, ada, "site", {}), {
    code: "WRONG_ARTIFACT_KIND",
  });
});

test("turning the API key off revokes it in the same commit that records the deployment", async () => {
  const { app, deployments, releases, scope, service } = await fixture();
  await service.deploy(owner, ada, "app", { capabilities: ["api-key"] });
  await service.deploy(owner, ada, "app", { port: 3000 });
  await service.deploy(owner, ada, "app", {
    capabilities: ["api-key", "everything-api"],
  });
  assert.deepEqual(
    releases.revokedKeys,
    [],
    "redeploys that keep the key leave it alone",
  );
  await service.deploy(owner, ada, "app", {
    capabilities: ["everything-api"],
  });
  assert.deepEqual(releases.revokedKeys, [app.id]);
  assert.deepEqual((await deployments.findByRelease(scope, 4))?.capabilities, [
    "everything-api",
  ]);
  await service.deploy(owner, ada, "app", { capabilities: [] });
  assert.equal(
    releases.revokedKeys.length,
    1,
    "an app without a key has nothing to revoke",
  );
});

test("a failed revocation records no deployment, so the key stays enabled rather than revivable", async () => {
  const { app, artifacts, deployments, reconciled, releases, service } =
    await fixture();
  await service.deploy(owner, ada, "app", { capabilities: ["api-key"] });
  releases.fault = "apiKey";
  await assert.rejects(
    service.deploy(owner, ada, "app", { capabilities: [] }),
    /apiKey failed/,
  );
  assert.equal(deployments.records.length, 1);
  assert.deepEqual(releases.revokedKeys, []);
  assert.equal(
    (await artifacts.getById({ ownerId: owner }, app.id))?.liveDeployment,
    1,
  );
  assert.equal(reconciled.length, 1);
});

test("rejected deployments never revoke or rotate the current key", async () => {
  const { deployments, releases, service } = await fixture();
  await service.deploy(owner, ada, "app", {
    capabilities: ["api-key"],
    diskGi: 2,
  });
  for (const [input, code] of [
    [{ capabilities: [], basedOn: 0 }, "RELEASE_CONFLICT"],
    [{ capabilities: [], build: 9 }, "BUILD_NOT_READY"],
    [{ capabilities: [], diskGi: 5 }, "DISK_SIZE_FIXED"],
    [{ capabilities: [], env: { APP_API_KEY: "mine" } }, "RESERVED_VARIABLE"],
  ] as const)
    await assert.rejects(service.deploy(owner, ada, "app", input), { code });
  assert.deepEqual(releases.revokedKeys, []);
  assert.equal(deployments.records.length, 1);
});
