import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { QueryFailedError, type DataSource } from "typeorm";
import { everythingAppClientId } from "@everything/artifact-contracts/everything-api";
import { releaseCatalog } from "../../backup/adapter/release-catalog.js";
import { AppApiNotReadyError } from "../error/app-api-client-errors.js";
import { PostgresAppApiClientBindingRepository } from "../repository/postgres-app-api-client-binding-repository.js";
import { PostgresAppClientResolutions } from "../repository/postgres-app-client-resolutions.js";
import { appApiClientMigrationName } from "../schema/app-api-client-layout.js";
import { AppApiActivation } from "../service/app-api-activation.js";
import { ScopedClientFence } from "../service/scoped-client-fence.js";
import { Answer, migratedDatabase, skip } from "./database-fixture.js";

const issuer = "https://everything.test/auth/realms/everything";

/** Whether the binding table and its migration record exist. */
async function layout(source: DataSource) {
  const [row] = (await source.query(
    `SELECT to_regclass('public.app_api_client_bindings') IS NOT NULL AS present,
      (SELECT count(*)::int FROM public.artifact_migrations WHERE name = $1) AS recorded`,
    [appApiClientMigrationName],
  )) as { present: boolean; recorded: number }[];
  return row!;
}

/** The PostgreSQL error code a statement failed with. */
async function failure(statement: Promise<unknown>): Promise<string> {
  try {
    await statement;
  } catch (error) {
    assert.ok(error instanceof QueryFailedError, String(error));
    return (error.driverError as { code: string }).code;
  }
  assert.fail("expected the statement to fail");
}

/** An activation gate over the database, with answers the test controls. */
function gate(source: DataSource) {
  const release = new Answer(true);
  const everything = new Answer(true);
  const keycloak = new Answer(true);
  const scope = new Answer(true);
  return {
    release,
    everything,
    keycloak,
    scope,
    activation: new AppApiActivation(
      source,
      release,
      everything,
      keycloak,
      scope,
    ),
  };
}

test(
  "the table is adopted only once the release is committed, both readers support it, and the client scope is exact, once, and matches its entity",
  { skip },
  async (context) => {
    const { source } = await migratedDatabase(context);
    const g = gate(source);
    assert.equal(await g.activation.activated(), false);
    assert.deepEqual(await layout(source), { present: false, recorded: 0 });
    // Before adoption the service starts with exactly the previous layout.
    const before = await source.driver.createSchemaBuilder().log();
    assert.ok(
      before.upQueries.some((query) =>
        query.query.includes("app_api_client_bindings"),
      ),
    );
    for (const [answer, reason] of [
      [g.release, "release"],
      [g.everything, "reader"],
      [g.keycloak, "backup"],
      [g.scope, "scope"],
    ] as const) {
      g.release.value = g.everything.value = g.keycloak.value = true;
      g.scope.value = true;
      answer.value = false;
      const error = await g.activation
        .requireIssuance()
        .catch((caught: unknown) => caught);
      assert.ok(error instanceof AppApiNotReadyError);
      assert.equal(error.reason, reason);
      assert.deepEqual(await layout(source), { present: false, recorded: 0 });
    }
    // Everything refuses first when nothing is ready, and the scope is read only once the rest is.
    g.release.value = g.everything.value = g.keycloak.value = false;
    g.scope.value = false;
    g.scope.calls = 0;
    await assert.rejects(g.activation.requireIssuance(), { reason: "release" });
    assert.equal(g.scope.calls, 0);
    g.release.value = g.everything.value = g.keycloak.value = true;
    g.scope.value = true;
    // Concurrent first issuances, by this service and another replica, adopt it exactly once.
    const other = gate(source);
    await Promise.all([
      g.activation.requireIssuance(),
      other.activation.requireIssuance(),
      g.activation.requireIssuance(),
    ]);
    assert.deepEqual(await layout(source), { present: true, recorded: 1 });
    assert.equal(await g.activation.activated(), true);
    // The table has exactly the entity's columns, types, and nullability, and nothing TypeORM would
    // create or retype for it. (The service's other tables' constraint names differ from TypeORM's
    // generated ones too, so constraint renames are not compared.)
    const columns = (await source.query(
      `SELECT column_name AS name, udt_name AS type, is_nullable = 'YES' AS nullable
       FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'app_api_client_bindings'`,
    )) as { name: string; type: string; nullable: boolean }[];
    const entity = source.getMetadata("app_api_client_bindings").columns;
    assert.deepEqual(
      columns.map((column) => column.name).sort(),
      entity.map((column) => column.databaseName).sort(),
    );
    for (const column of entity) {
      const physical = columns.find((c) => c.name === column.databaseName)!;
      assert.equal(physical.nullable, column.isNullable, column.databaseName);
      assert.equal(
        physical.type,
        {
          uuid: "uuid",
          text: "text",
          integer: "int4",
          timestamptz: "timestamptz",
        }[String(column.type)],
        column.databaseName,
      );
    }
    assert.equal(
      (await source.driver.createSchemaBuilder().log()).upQueries.some(
        ({ query }) =>
          query.includes('"app_api_client_bindings"') &&
          !/(DROP|ADD) CONSTRAINT/.test(query),
      ),
      false,
    );
    // Later issuances re-check the readers but not the release.
    const releaseCalls = g.release.calls;
    g.release.value = false;
    await g.activation.requireIssuance();
    assert.equal(g.release.calls, releaseCalls);
    g.everything.value = false;
    await assert.rejects(g.activation.requireIssuance(), { reason: "reader" });
    g.everything.value = true;
    g.keycloak.value = false;
    await assert.rejects(g.activation.requireIssuance(), { reason: "backup" });
    // A table without its record, or a record without its table, needs review.
    await source.query(
      "DELETE FROM public.artifact_migrations WHERE name = $1",
      [appApiClientMigrationName],
    );
    await assert.rejects(g.activation.activated(), /needs review/);
  },
);

test(
  "binding records allow only the lifecycle's transitions, with unique identities and cascading deletes",
  { skip },
  async (context) => {
    const { source, records } = await migratedDatabase(context);
    await gate(source).activation.requireIssuance();
    const bindings = new PostgresAppApiClientBindingRepository(source);
    const scope = await records.app();
    const other = await records.app();
    const keycloakId = randomUUID();
    const reserved = await bindings.reserve(scope, keycloakId);
    assert.equal(reserved.clientId, `everything-app-${scope.artifactId}`);
    assert.deepEqual(
      {
        state: reserved.state,
        generation: reserved.generation,
        subject: reserved.subject,
      },
      { state: "pending", generation: 1, subject: null },
    );
    // One binding per app, and Keycloak IDs are never shared.
    assert.equal(await failure(bindings.reserve(scope, randomUUID())), "23505");
    assert.equal(await failure(bindings.reserve(other, keycloakId)), "23505");
    // Out-of-scope reads find nothing.
    assert.equal(
      await bindings.find({
        ownerId: "intruder",
        artifactId: scope.artifactId,
      }),
      undefined,
    );
    // Activation needs a pinned subject.
    assert.equal(await bindings.activate(scope, 1), false);
    assert.equal(await bindings.pin(scope, 2, "subject-a"), false);
    assert.equal(await bindings.pin(scope, 1, "subject-a"), true);
    assert.equal(await bindings.pin(scope, 1, "subject-a"), true);
    assert.equal(await bindings.pin(scope, 1, "subject-b"), false);
    // Subjects are unique across apps.
    await bindings.reserve(other, randomUUID());
    assert.equal(await failure(bindings.pin(other, 1, "subject-a")), "23505");
    assert.equal(await bindings.activate(scope, 2), false);
    assert.equal(await bindings.activate(scope, 1), true);
    assert.equal(await bindings.activate(scope, 1), false);
    assert.equal(await bindings.pin(scope, 1, "subject-a"), false);
    assert.equal((await bindings.find(scope))!.state, "active");
    // Renewal only from a revoked generation, with a new identity and no subject.
    assert.equal(await bindings.renew(scope, 1, randomUUID()), undefined);
    await bindings.revoke(scope);
    assert.equal((await bindings.find(scope))!.state, "revoked");
    await bindings.discard(scope, 2);
    assert.ok(
      await bindings.find(scope),
      "another generation is not discarded",
    );
    const nextId = randomUUID();
    const renewed = (await bindings.renew(scope, 1, nextId))!;
    assert.deepEqual(
      [renewed.generation, renewed.keycloakId, renewed.subject, renewed.state],
      [2, nextId, null, "pending"],
    );
    assert.equal(await bindings.renew(scope, 1, randomUUID()), undefined);
    // A deletion record survives revocation and discarding.
    await bindings.markDeleting(scope);
    await bindings.revoke(scope);
    await bindings.discard(scope, 2);
    assert.equal((await bindings.find(scope))!.state, "deleting");
    assert.equal(await bindings.renew(scope, 2, randomUUID()), undefined);
    // An app with no binding gets a deletion record without a client.
    const fresh = await records.app();
    await bindings.markDeleting(fresh);
    await bindings.markDeleting(fresh);
    const tombstone = (await bindings.find(fresh))!;
    assert.deepEqual(
      [tombstone.state, tombstone.keycloakId, tombstone.subject],
      ["deleting", null, null],
    );
    // Discard deletes only revoked generations.
    await bindings.revoke(other);
    await bindings.discard(other, 1);
    assert.equal(await bindings.find(other), undefined);
    // The checks refuse records the lifecycle never writes.
    const insert = (values: Record<string, unknown>) =>
      source.query(
        `INSERT INTO app_api_client_bindings (id, owner_id, artifact_id, client_id, keycloak_id, subject, generation, state)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          randomUUID(),
          values.owner ?? "owner",
          values.artifact,
          values.clientId ?? `everything-app-${String(values.artifact)}`,
          "keycloakId" in values ? values.keycloakId : randomUUID(),
          values.subject ?? null,
          values.generation ?? 1,
          values.state ?? "pending",
        ],
      );
    const spare = await records.app();
    for (const [label, values] of [
      ["unknown state", { state: "accepted" }],
      ["active without subject", { state: "active" }],
      ["pending without Keycloak ID", { keycloakId: null }],
      [
        "another app's client ID",
        { clientId: `everything-app-${randomUUID()}` },
      ],
      ["generation 0", { generation: 0 }],
      ["empty subject", { subject: "" }],
    ] as const)
      assert.equal(
        await failure(insert({ artifact: spare.artifactId, ...values })),
        "23514",
        label,
      );
    // Deleting the app deletes its binding.
    await source.query("DELETE FROM artifacts WHERE id = $1", [
      scope.artifactId,
    ]);
    assert.equal(await bindings.find(scope), undefined);
  },
);

test(
  "only Everything's resolution of an active binding, for the same owner's dynamic app with the API live, succeeds",
  { skip },
  async (context) => {
    const { source, records } = await migratedDatabase(context);
    const resolutions = new PostgresAppClientResolutions(source, issuer);
    const scope = await records.app();
    const identity = {
      issuer,
      clientId: `everything-app-${scope.artifactId}`,
      subject: "subject-a",
    };
    // An installation that never adopted the table has nothing to resolve.
    assert.equal(await resolutions.resolve(identity), undefined);
    await gate(source).activation.requireIssuance();
    const bindings = new PostgresAppApiClientBindingRepository(source);
    await records.deploy(scope, 1, ["everything-api"]);
    await bindings.reserve(scope, randomUUID());
    await bindings.pin(scope, 1, "subject-a");
    // Pending is not accepted.
    assert.equal(await resolutions.resolve(identity), undefined);
    await bindings.activate(scope, 1);
    assert.deepEqual(await resolutions.resolve(identity), {
      ownerId: "owner",
      appId: scope.artifactId,
    });
    for (const [label, changed] of [
      ["another issuer", { ...identity, issuer: `${issuer}-other` }],
      [
        "another client",
        { ...identity, clientId: `everything-app-${randomUUID()}` },
      ],
      ["another subject", { ...identity, subject: "subject-b" }],
      ["an empty subject", { ...identity, subject: "" }],
    ] as const)
      assert.equal(await resolutions.resolve(changed), undefined, label);
    // A live release without the API, or no live release, is not accepted.
    await records.deploy(scope, 2, ["api-key"], { revokeAppApiClient: false });
    assert.equal(await resolutions.resolve(identity), undefined);
    await records.deploy(scope, 3, ["everything-api"]);
    assert.ok(await resolutions.resolve(identity));
    await source.query(
      "UPDATE artifacts SET live_deployment = NULL WHERE id = $1",
      [scope.artifactId],
    );
    assert.equal(await resolutions.resolve(identity), undefined);
    await records.deploy(scope, 4, ["everything-api"]);
    assert.ok(await resolutions.resolve(identity));
    // A stopped app's binding still resolves: stopping is not revocation.
    await source.query("UPDATE artifacts SET running = false WHERE id = $1", [
      scope.artifactId,
    ]);
    assert.ok(await resolutions.resolve(identity));
    // A binding recorded for another owner than the app's is never accepted.
    await source.query(
      "UPDATE app_api_client_bindings SET owner_id = 'intruder' WHERE artifact_id = $1",
      [scope.artifactId],
    );
    assert.equal(await resolutions.resolve(identity), undefined);
    await source.query(
      "UPDATE app_api_client_bindings SET owner_id = 'owner' WHERE artifact_id = $1",
      [scope.artifactId],
    );
    // Revoked and deleting bindings are not accepted.
    await bindings.revoke(scope);
    assert.equal(await resolutions.resolve(identity), undefined);
    await bindings.markDeleting(scope);
    assert.equal(await resolutions.resolve(identity), undefined);
    // A static app is never accepted, whatever its binding says.
    const page = await records.app("owner", "static");
    await source.query(
      `INSERT INTO app_api_client_bindings (id, owner_id, artifact_id, client_id, keycloak_id, subject, generation, state)
       VALUES ($1, 'owner', $2, $3, $4, 'subject-static', 1, 'active')`,
      [
        randomUUID(),
        page.artifactId,
        `everything-app-${page.artifactId}`,
        randomUUID(),
      ],
    );
    assert.equal(
      await resolutions.resolve({
        issuer,
        clientId: `everything-app-${page.artifactId}`,
        subject: "subject-static",
      }),
      undefined,
    );
    assert.throws(() => new PostgresAppClientResolutions(source, " "));
  },
);

test(
  "a release that turns the API off revokes the scoped client in its own transaction, with or without the table",
  { skip },
  async (context) => {
    const { source, records } = await migratedDatabase(context);
    const scope = await records.app();
    // Without the table, the release commits as before.
    await records.deploy(scope, 1, []);
    await records.deploy(scope, 2, ["everything-api"]);
    await gate(source).activation.requireIssuance();
    const bindings = new PostgresAppApiClientBindingRepository(source);
    await bindings.reserve(scope, randomUUID());
    await bindings.pin(scope, 1, "subject-a");
    await bindings.activate(scope, 1);
    // A release that keeps the API leaves it alone.
    await records.deploy(scope, 3, ["everything-api"]);
    assert.equal((await bindings.find(scope))!.state, "active");
    await records.deploy(scope, 4, []);
    assert.equal((await bindings.find(scope))!.state, "revoked");
    // A failed release revokes nothing.
    const other = await records.app();
    await records.deploy(other, 1, ["everything-api"]);
    await bindings.reserve(other, randomUUID());
    await bindings.pin(other, 1, "subject-b");
    await bindings.activate(other, 1);
    await assert.rejects(records.deploy(other, 1, []));
    assert.equal((await bindings.find(other))!.state, "active");
    // A deletion record is not changed by a release.
    await bindings.markDeleting(other);
    await records.deploy(other, 2, []);
    assert.equal((await bindings.find(other))!.state, "deleting");
  },
);

/** Keycloak's side of a revert, over a set of scoped clients the test controls. */
function keycloakClients() {
  const clients = new Map<string, string>();
  const removed: string[] = [];
  return {
    clients,
    removed,
    /** A scoped client in Keycloak for this app under this Keycloak ID. */
    add(appId: string, keycloakId: string) {
      clients.set(keycloakId, everythingAppClientId(appId));
    },
    cleanup: {
      removeScoped: async (appId: string, keycloakId: string) => {
        removed.push(`${appId}/${keycloakId}`);
        if (clients.get(keycloakId) === everythingAppClientId(appId))
          clients.delete(keycloakId);
      },
      scopedClients: async () =>
        [...clients].map(([id, clientId]) => ({ id, clientId })),
    },
  };
}

test(
  "revert checks every refusal, changing nothing, before it deletes never-accepted clients and returns to the previous layout",
  { skip },
  async (context) => {
    // Named like an operator's disposable source, so the offline catalog can read it afterwards.
    const name = `backup_source_${randomBytes(16).toString("hex")}`;
    const { source, records } = await migratedDatabase(context, name);
    const g = gate(source);
    const k = keycloakClients();
    let maintenance = false;
    const revert = async () => {
      const { outcome, fence } = await g.activation.revert(
        k.cleanup,
        async () => maintenance,
      );
      await fence?.release();
      return outcome;
    };
    assert.deepEqual(await revert(), { state: "not-activated" });
    await g.activation.requireIssuance();
    const bindings = new PostgresAppApiClientBindingRepository(source);
    // A pending client whose subject is already pinned, as before its Secret is written.
    const pinned = await records.app();
    const pinnedId = randomUUID();
    await bindings.reserve(pinned, pinnedId);
    await bindings.pin(pinned, 1, "subject-pinned");
    k.add(pinned.artifactId, pinnedId);
    const active = await records.app();
    const activeId = randomUUID();
    await bindings.reserve(active, activeId);
    await bindings.pin(active, 1, "subject-a");
    await bindings.activate(active, 1);
    k.add(active.artifactId, activeId);
    const snapshot = async () => ({
      layout: await layout(source),
      rows: await source.query(
        "SELECT artifact_id, keycloak_id, state, subject FROM app_api_client_bindings ORDER BY artifact_id",
      ),
      clients: [...k.clients].sort(),
    });
    const before = await snapshot();
    // Every refusal leaves the table, its rows, and Keycloak's clients exactly as they were.
    assert.deepEqual(await revert(), {
      state: "refused",
      reason: "clients",
      active: 1,
      deleting: 0,
      unrecordedClients: 0,
    });
    assert.deepEqual(await snapshot(), before);
    await bindings.markDeleting(active);
    assert.deepEqual(await revert(), {
      state: "refused",
      reason: "clients",
      active: 0,
      deleting: 1,
      unrecordedClients: 0,
    });
    assert.deepEqual(k.removed, []);
    // Once the app is gone, only the pinned pending client and a revoked one remain recorded.
    await source.query("DELETE FROM artifacts WHERE id = $1", [
      active.artifactId,
    ]);
    k.clients.delete(activeId);
    const revoked = await records.app();
    const revokedId = randomUUID();
    await bindings.reserve(revoked, revokedId);
    await bindings.revoke(revoked);
    k.add(revoked.artifactId, revokedId);
    const recorded = await snapshot();
    // A scoped client no binding records, and a recorded ID now holding another app's client ID, are
    // each refused without deleting anything.
    const stray = randomUUID();
    k.add(randomUUID(), stray);
    assert.deepEqual(await revert(), {
      state: "refused",
      reason: "clients",
      active: 0,
      deleting: 0,
      unrecordedClients: 1,
    });
    k.clients.delete(stray);
    k.clients.set(revokedId, everythingAppClientId(pinned.artifactId));
    assert.deepEqual(await revert(), {
      state: "refused",
      reason: "clients",
      active: 0,
      deleting: 0,
      unrecordedClients: 1,
    });
    k.add(revoked.artifactId, revokedId);
    assert.deepEqual(k.removed, []);
    assert.deepEqual(await snapshot(), recorded);
    // A backup's hold refuses too, before anything is read or deleted.
    maintenance = true;
    assert.deepEqual(await revert(), {
      state: "refused",
      reason: "maintenance",
    });
    maintenance = false;
    assert.deepEqual(await snapshot(), recorded);
    // The pinned subject still provisions: nothing a refused revert did changed its client.
    assert.equal((await bindings.find(pinned))?.subject, "subject-pinned");
    assert.equal(k.clients.has(pinnedId), true);
    // With nothing to refuse, the never-accepted clients are deleted and the table dropped.
    const { outcome, fence } = await g.activation.revert(
      k.cleanup,
      async () => false,
    );
    assert.deepEqual(outcome, { state: "reverted", removedClients: 2 });
    assert.deepEqual(
      k.removed.sort(),
      [
        `${pinned.artifactId}/${pinnedId}`,
        `${revoked.artifactId}/${revokedId}`,
      ].sort(),
    );
    assert.deepEqual([...k.clients], []);
    assert.deepEqual(await layout(source), { present: false, recorded: 0 });
    // While the revert holds the fence, nothing adopts the table again or reaches Keycloak.
    const fenced = new ScopedClientFence(source);
    await assert.rejects(
      fenced.run(() => g.activation.requireIssuance()),
      { reason: "revert" },
    );
    assert.deepEqual(await layout(source), { present: false, recorded: 0 });
    assert.deepEqual(
      (await g.activation.revert(k.cleanup, async () => false)).outcome,
      { state: "refused", reason: "busy" },
    );
    await fence!.release();
    assert.equal(await g.activation.activated(), false);
    assert.deepEqual(await revert(), { state: "not-activated" });
    // The previous release's catalog reads the database again: exactly the old files.
    const directory = await mkdtemp(join(tmpdir(), "revert-catalog-"));
    try {
      await releaseCatalog(source, false).capture(join(directory, "out"));
      assert.deepEqual((await readdir(join(directory, "out"))).sort(), [
        "app_api_keys.rows",
        "app_credential_bindings.rows",
        "app_credential_generations.rows",
        "artifact_builds.rows",
        "artifact_deployments.rows",
        "artifact_revisions.rows",
        "artifacts.rows",
        "catalog",
        "credential_records.rows",
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    // Once the fence is released, the release adopts the table again on the next new client.
    await fenced.run(() => g.activation.requireIssuance());
    assert.deepEqual(await layout(source), { present: true, recorded: 1 });
  },
);

test(
  "a revert and a change to an app's scoped client never overlap: whichever holds the fence first finishes, and the other refuses, changing nothing",
  { skip },
  async (context) => {
    const { source, records } = await migratedDatabase(context);
    const g = gate(source);
    const k = keycloakClients();
    const fence = new ScopedClientFence(source);
    await fence.run(() => g.activation.requireIssuance());
    const bindings = new PostgresAppApiClientBindingRepository(source);
    const app = await records.app();
    // A change is between reserving its client's ID and creating the client in Keycloak.
    let created: () => void = () => {};
    const creating = new Promise<void>((resolve) => (created = resolve));
    let reserved: () => void = () => {};
    const reservedSignal = new Promise<void>((resolve) => (reserved = resolve));
    const keycloakId = randomUUID();
    const change = fence.run(async () => {
      await g.activation.requireIssuance();
      await bindings.reserve(app, keycloakId);
      reserved();
      await creating;
      k.add(app.artifactId, keycloakId);
      await bindings.pin(app, 1, "subject-in-flight");
    });
    await reservedSignal;
    // The revert refuses while the change holds the fence, before reading or deleting anything.
    const during = await g.activation.revert(k.cleanup, async () => false);
    assert.deepEqual(during.outcome, { state: "refused", reason: "busy" });
    assert.equal(during.fence, undefined);
    created();
    await change;
    assert.deepEqual(k.removed, []);
    assert.equal((await bindings.find(app))?.subject, "subject-in-flight");
    assert.equal(k.clients.has(keycloakId), true);
    // Once it has finished, the revert runs, and holds the fence: the next change refuses at once,
    // before reading its binding, adopting the table, or reaching Keycloak.
    const { outcome, fence: held } = await g.activation.revert(
      k.cleanup,
      async () => false,
    );
    assert.deepEqual(outcome, { state: "reverted", removedClients: 1 });
    let reached = false;
    await assert.rejects(
      fence.run(async () => {
        reached = true;
      }),
      { reason: "revert" },
    );
    assert.equal(reached, false);
    assert.deepEqual(await layout(source), { present: false, recorded: 0 });
    // A held fence dies with its connection, as when the revert's container stops in a rollback.
    const holders = (await source.query(
      "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND mode = 'ExclusiveLock' AND granted",
    )) as { pid: number }[];
    assert.equal(holders.length, 1);
    await source.query("SELECT pg_terminate_backend($1)", [holders[0]!.pid]);
    await fence.run(async () => {
      reached = true;
    });
    assert.equal(reached, true);
    // Releasing it afterwards discards the dead connection instead of failing.
    await held!.release();
  },
);
