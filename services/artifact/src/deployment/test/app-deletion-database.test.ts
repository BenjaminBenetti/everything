import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  defaultDeploymentSettings,
  type ArtifactCapability,
} from "@everything/artifact-contracts";
import { everythingAppClientId } from "@everything/artifact-contracts/everything-api";
import { records as recordFile } from "@everything/persistence/backup-records";
import type { DataSource } from "typeorm";
import { PostgresArtifactRepository } from "../../artifact/repository/postgres-artifact-repository.js";
import { ArtifactLifecycleService } from "../../artifact/service/artifact-lifecycle-service.js";
import { ArtifactLock } from "../../artifact/service/artifact-lock.js";
import { ArtifactLookup } from "../../artifact/service/artifact-lookup.js";
import { ArtifactService } from "../../artifact/service/artifact-service.js";
import { releaseCatalog } from "../../backup/adapter/release-catalog.js";
import type { AppApiClients } from "../../capability/interface/app-api-clients.js";
import { PostgresAppApiClientBindingRepository } from "../../capability/repository/postgres-app-api-client-binding-repository.js";
import { PostgresAppClientResolutions } from "../../capability/repository/postgres-app-client-resolutions.js";
import { AppApiActivation } from "../../capability/service/app-api-activation.js";
import { ProvisionedArtifactCapabilities } from "../../capability/service/artifact-capabilities.js";
import { EverythingApiCapability } from "../../capability/service/everything-api-capability.js";
import { ScopedClientFence } from "../../capability/service/scoped-client-fence.js";
import {
  Answer,
  migratedDatabase,
  skip,
} from "../../capability/test/database-fixture.js";
import {
  MemoryCredentialGrants,
  MemoryCredentialSecrets,
} from "../../credential/test/credential-fixture.js";
import { PostgresAppRetirement } from "../repository/postgres-app-retirement.js";
import { PostgresDeploymentRepository } from "../repository/postgres-deployment-repository.js";
import { PostgresReleaseStore } from "../repository/postgres-release-store.js";
import { WorkloadReconciler } from "../service/workload-reconciler.js";

const issuer = "https://everything.test/auth/realms/everything";
const author = { id: "agent", name: "Ada" };

/** Keycloak's side: scoped clients under their reserved IDs, created and deleted on request. */
function keycloak() {
  const scoped = new Map<string, { appId: string; subject: string }>();
  const clients: AppApiClients = {
    matchesMapped: async () => false,
    repairMapped: async () => undefined,
    requireAppApiScope: async () => {},
    provisionScoped: async ({ appId, keycloakId, subject }) => {
      const client = scoped.get(keycloakId) ?? {
        appId,
        subject: subject ?? randomUUID(),
      };
      scoped.set(keycloakId, client);
      return {
        clientId: everythingAppClientId(appId),
        clientSecret: `secret-${keycloakId}`,
        subject: client.subject,
      };
    },
    removeMapped: async () => {},
    removeScoped: async (appId, keycloakId) => {
      if (scoped.get(keycloakId)?.appId === appId) scoped.delete(keycloakId);
    },
  };
  return { scoped, clients };
}

/**
 * The artifact service's deletion, reconciliation, and Everything API provider over a real
 * database, with only Keycloak, Kubernetes, and app databases recorded instead of reached.
 */
function service(source: DataSource) {
  const k = keycloak();
  const repository = new PostgresArtifactRepository(source);
  const deployments = new PostgresDeploymentRepository(source);
  const activation = new AppApiActivation(
    source,
    new Answer(true),
    new Answer(true),
    new Answer(true),
    new Answer(true),
  );
  const secrets = new Map<string, Readonly<Record<string, string>>>();
  const capabilities = new ProvisionedArtifactCapabilities(
    [
      new EverythingApiCapability(
        k.clients,
        new PostgresAppApiClientBindingRepository(source),
        activation,
        { apiUrl: "http://everything:8080", tokenUrl: `${issuer}/token` },
        new ScopedClientFence(source),
      ),
    ],
    {
      write: async (appId, name, values) => {
        secrets.set(`${appId}/${name}`, values);
        return `app-${appId}-${name}`;
      },
      remove: async (appId, name) => void secrets.delete(`${appId}/${name}`),
    },
  );
  const workloads = {
    applied: [] as string[],
    stopped: [] as string[],
    databases: [] as string[],
    failRemove: new Set<string>(),
  };
  const lock = new ArtifactLock();
  const reconciler = new WorkloadReconciler(
    repository,
    deployments,
    {
      apply: async ({ artifactId }: { artifactId: string }) =>
        void workloads.applied.push(artifactId),
      stop: async (id: string) => void workloads.stopped.push(id),
      remove: async (id: string) => {
        if (workloads.failRemove.has(id))
          throw new Error("Kubernetes is unavailable");
      },
      runtimes: async () => new Map(),
      heldCredentials: async () => new Map(),
      logs: async () => "",
      databasePassword: async () => undefined,
      writeDatabaseSecret: async () => {},
    } as never,
    {
      ensure: async (id) => {
        workloads.databases.push(id);
        return {} as never;
      },
      remove: async () => {},
    },
    "registry.test",
    capabilities,
    lock,
    new MemoryCredentialGrants(),
    new MemoryCredentialSecrets(),
  );
  const lookup = new ArtifactLookup(repository);
  const deletion = new ArtifactService(
    repository,
    {} as never,
    {} as never,
    deployments,
    { runtimes: async () => new Map() },
    {
      builds: { cancel: async () => {} },
      workloads: reconciler,
      retirement: new PostgresAppRetirement(source),
    },
    lookup,
    lock,
    { artifact: "http://apps.test", publicApps: "http://public.apps.test" },
    { states: async () => new Map() },
  );
  const lifecycle = new ArtifactLifecycleService(
    repository,
    lookup,
    lock,
    reconciler,
  );
  const releases = new PostgresReleaseStore(source);
  return {
    k,
    secrets,
    workloads,
    reconciler,
    deletion,
    lifecycle,
    activation,
    bindings: new PostgresAppApiClientBindingRepository(source),
    resolutions: new PostgresAppClientResolutions(source, issuer),
    artifacts: repository,
    /** A new running app whose release `release` has these capabilities and a database. */
    deployed: async (
      capabilities: readonly ArtifactCapability[],
      ownerId = "owner",
    ) => {
      const created = await repository.create(
        { ownerId },
        {
          slug: `app-${randomUUID().slice(0, 8)}`,
          kind: "dynamic",
          title: "App",
          description: "",
        },
        author,
      );
      const scope = { ownerId, artifactId: created.id };
      await deploy(scope, 1, capabilities);
      return scope;
    },
    deploy,
    reconcile: async (scope: { ownerId: string; artifactId: string }) =>
      reconciler.reconcile(
        (await repository.getById(
          { ownerId: scope.ownerId },
          scope.artifactId,
        ))!,
      ),
  };
  /** Commit release `release`, as an explicit deploy does. */
  async function deploy(
    scope: { ownerId: string; artifactId: string },
    release: number,
    capabilities: readonly ArtifactCapability[],
  ) {
    await releases.commit(scope, {
      grants: undefined,
      revokeApiKey: false,
      revokeAppApiClient: !capabilities.includes("everything-api"),
      deployment: {
        release,
        author,
        build: 1,
        imageDigest: `sha256:${"a".repeat(64)}`,
        ...defaultDeploymentSettings,
        database: true,
        capabilities,
      },
      changes: {
        release,
        liveDeployment: release,
        running: true,
        updatedBy: author,
      },
    });
  }
}

/** Capture the app catalog as a Settings backup does; return each app's archived binding state. */
async function capture(source: DataSource) {
  const dir = await mkdtemp(join(tmpdir(), "deletion-capture-"));
  try {
    await releaseCatalog(source, false).capture(join(dir, "out"));
    const apps = new Map<string, { owner: string; live: unknown }>();
    for await (const value of recordFile(join(dir, "out", "artifacts.rows"))) {
      const row = JSON.parse(value) as {
        id: string;
        owner_id: string;
        live_deployment: unknown;
      };
      apps.set(row.id, { owner: row.owner_id, live: row.live_deployment });
    }
    const bindings = new Map<string, { state: string; owner: string }>();
    for await (const value of recordFile(
      join(dir, "out", "app_api_client_bindings.rows"),
    )) {
      const row = JSON.parse(value) as {
        artifact_id: string;
        owner_id: string;
        state: string;
      };
      bindings.set(row.artifact_id, { state: row.state, owner: row.owner_id });
    }
    return { apps, bindings };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test(
  "a deletion record keeps an app stopped, whether or not its live release enables the Everything API, and nothing is provisioned for it",
  { skip },
  async (context) => {
    const { source } = await migratedDatabase(context);
    const s = service(source);
    // An unrelated app's first grant adopts scoped clients.
    const other = await s.deployed(["everything-api"]);
    await s.reconcile(other);
    assert.equal((await s.bindings.find(other))?.state, "active");
    const enabled = await s.deployed(["everything-api"]);
    await s.reconcile(enabled);
    const disabled = await s.deployed([]);
    await s.reconcile(disabled);
    // Both deletions fail after their cleanup began.
    for (const app of [enabled, disabled]) {
      s.workloads.failRemove.add(app.artifactId);
      await assert.rejects(
        s.deletion.delete(app.ownerId, app.artifactId, author),
        { code: "APP_DELETION_INCOMPLETE" },
      );
      assert.equal((await s.bindings.find(app))?.state, "deleting");
    }
    // The disabled app keeps its live release and still says running; an explicit deploy gives the
    // enabled one a live release with the API again, as can happen after a restore.
    await s.deploy(enabled, 2, ["everything-api"]);
    const stored = await s.artifacts.getById(
      { ownerId: disabled.ownerId },
      disabled.artifactId,
    );
    assert.deepEqual([stored?.running, stored?.liveDeployment], [true, 1]);
    s.workloads.applied.length = 0;
    s.workloads.stopped.length = 0;
    s.workloads.databases.length = 0;
    const clientsBefore = new Set(s.k.scoped.keys());
    for (const app of [enabled, disabled])
      await assert.rejects(s.reconcile(app), { code: "APP_BEING_DELETED" });
    // Each was stopped before any database, credential, client, or workload was provisioned.
    assert.deepEqual(s.workloads.stopped.sort(), [
      ...[enabled.artifactId, disabled.artifactId].sort(),
    ]);
    assert.deepEqual(s.workloads.applied, []);
    assert.deepEqual(s.workloads.databases, []);
    assert.deepEqual(new Set(s.k.scoped.keys()), clientsBefore);
    for (const app of [enabled, disabled])
      assert.equal(
        s.secrets.get(`${app.artifactId}/everything-api`),
        undefined,
      );
    // Starting either again is refused the same way.
    await assert.rejects(
      s.lifecycle.start(disabled.ownerId, author, disabled.artifactId),
      { code: "APP_BEING_DELETED" },
    );
    assert.deepEqual(s.workloads.applied, []);
    // Resuming after maintenance leaves both stopped and runs the unrelated app as before.
    s.workloads.stopped.length = 0;
    await s.reconciler.resume([]);
    assert.deepEqual(s.workloads.applied, [other.artifactId]);
    assert.deepEqual([...new Set(s.workloads.stopped)].sort(), [
      ...[enabled.artifactId, disabled.artifactId].sort(),
    ]);
    assert.equal((await s.bindings.find(other))?.state, "active");
    // Deleting each again, once stopped, finishes.
    for (const app of [enabled, disabled]) {
      s.workloads.failRemove.delete(app.artifactId);
      await s.lifecycle
        .stop(app.ownerId, author, app.artifactId)
        .catch(() => undefined);
      await s.deletion.delete(app.ownerId, app.artifactId, author, true);
      assert.equal(
        await s.artifacts.getById({ ownerId: app.ownerId }, app.artifactId),
        undefined,
      );
      assert.equal(await s.bindings.find(app), undefined);
    }
  },
);

test(
  "retiring an app and recording its deletion are one transaction: an interruption leaves a valid backup, no accepted client, and a deletion that can be retried",
  { skip },
  async (context) => {
    // Named like an operator's disposable source, which the offline catalog captures as a backup does.
    const { source } = await migratedDatabase(
      context,
      `backup_source_${randomBytes(16).toString("hex")}`,
    );
    const s = service(source);
    const app = await s.deployed(["everything-api"]);
    await s.reconcile(app);
    const active = (await s.bindings.find(app))!;
    const identity = {
      issuer,
      clientId: everythingAppClientId(app.artifactId),
      subject: active.subject!,
    };
    assert.ok(await s.resolutions.resolve(identity));
    // A failure inside the retirement's transaction, after the app's record was written: nothing of it
    // is kept, and the deletion reports that failure, not an incomplete deletion.
    await source.query(
      "ALTER TABLE app_api_client_bindings ADD CONSTRAINT deletion_test_block CHECK (state <> 'deleting') NOT VALID",
    );
    await assert.rejects(
      s.deletion.delete(app.ownerId, app.artifactId, author),
      (error: Error & { code?: string }) =>
        error.code !== "APP_DELETION_INCOMPLETE",
    );
    await source.query(
      "ALTER TABLE app_api_client_bindings DROP CONSTRAINT deletion_test_block",
    );
    const untouched = await s.artifacts.getById(
      { ownerId: app.ownerId },
      app.artifactId,
    );
    assert.deepEqual(
      [untouched?.running, untouched?.liveDeployment],
      [true, 1],
    );
    assert.equal((await s.bindings.find(app))?.state, "active");
    assert.ok(await s.resolutions.resolve(identity));
    // Interrupted right after the retirement committed: the app is unpublished and its deletion
    // recorded together, its client is no longer accepted, and a Settings backup stays valid, its
    // deletion record bound to an existing dynamic app of the same owner.
    s.workloads.failRemove.add(app.artifactId);
    const deletion = s.deletion.delete(app.ownerId, app.artifactId, author);
    await assert.rejects(deletion, { code: "APP_DELETION_INCOMPLETE" });
    const retired = await s.artifacts.getById(
      { ownerId: app.ownerId },
      app.artifactId,
    );
    assert.deepEqual(
      [retired?.running, retired?.liveDeployment, retired?.release],
      [false, null, 1],
    );
    assert.equal((await s.bindings.find(app))?.state, "deleting");
    assert.equal(await s.resolutions.resolve(identity), undefined);
    const archive = await capture(source);
    assert.deepEqual(archive.bindings.get(app.artifactId), {
      state: "deleting",
      owner: app.ownerId,
    });
    assert.deepEqual(archive.apps.get(app.artifactId), {
      owner: app.ownerId,
      live: null,
    });
    // A regrant is never given: the record refuses it, even after an explicit deploy.
    await s.deploy(app, 2, ["everything-api"]);
    await assert.rejects(s.reconcile(app), { code: "APP_BEING_DELETED" });
    assert.equal((await s.bindings.find(app))?.generation, 1);
    // Deleting again finishes.
    s.workloads.failRemove.clear();
    await s.lifecycle.stop(app.ownerId, author, app.artifactId).catch(() => {});
    await s.deletion.delete(app.ownerId, app.artifactId, author, true);
    assert.equal(await s.bindings.find(app), undefined);
  },
);

test(
  "before scoped app clients are adopted, deleting only stops and unpublishes, and creates no table",
  { skip },
  async (context) => {
    const { source } = await migratedDatabase(context);
    const s = service(source);
    const app = await s.deployed(["everything-api"]);
    const plain = await s.deployed([]);
    for (const a of [app, plain]) s.workloads.failRemove.add(a.artifactId);
    await assert.rejects(
      s.deletion.delete(app.ownerId, app.artifactId, author),
      {
        code: "APP_DELETION_INCOMPLETE",
      },
    );
    await assert.rejects(
      s.deletion.delete(plain.ownerId, plain.artifactId, author),
      { code: "APP_DELETION_INCOMPLETE" },
    );
    assert.equal(await s.activation.activated(), false);
    const stored = await s.artifacts.getById(
      { ownerId: app.ownerId },
      app.artifactId,
    );
    assert.deepEqual([stored?.running, stored?.liveDeployment], [false, null]);
    const kept = await s.artifacts.getById(
      { ownerId: plain.ownerId },
      plain.artifactId,
    );
    assert.deepEqual([kept?.running, kept?.liveDeployment], [true, 1]);
    // The app without the API runs as before; nothing adopts the table.
    s.workloads.applied.length = 0;
    await s.reconcile(plain);
    assert.deepEqual(s.workloads.applied, [plain.artifactId]);
    assert.equal(await s.activation.activated(), false);
  },
);
