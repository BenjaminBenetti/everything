import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  everythingAppClaims,
  everythingAppClientId,
} from "@everything/artifact-contracts/everything-api";
import {
  AppApiClientDeletingError,
  AppApiNotReadyError,
} from "../error/app-api-client-errors.js";
import { ProvisionedArtifactCapabilities } from "../service/artifact-capabilities.js";
import { EverythingApiCapability } from "../service/everything-api-capability.js";
import {
  FakeActivation,
  MemoryAppApiClientBindings,
  RecordingFence,
} from "./app-api-client-binding-fixture.js";
import { FakeKeycloak } from "./keycloak-fixture.js";

const owner = { id: "6f1c1f6e-8c7e-4c4b-9a43-2d8b8f7c8f11", ownerId: "owner" };
const scope = { ownerId: owner.ownerId, artifactId: owner.id };
const endpoints = {
  apiUrl: "http://everything:8080",
  tokenUrl: "http://keycloak/token",
};

/** The capability over the fake Keycloak, in-memory bindings and gate, with its Secret writes recorded. */
function setup() {
  const keycloak = new FakeKeycloak();
  const bindings = new MemoryAppApiClientBindings();
  const activation = new FakeActivation(bindings.log);
  const fence = new RecordingFence();
  const secrets: Record<string, Readonly<Record<string, string>>> = {};
  let failWrite = false;
  const capability = new EverythingApiCapability(
    keycloak.adapter(),
    bindings,
    activation,
    endpoints,
    fence,
  );
  const capabilities = new ProvisionedArtifactCapabilities([capability], {
    write: async (app, name, values) => {
      if (failWrite) throw new Error("Kubernetes is unavailable");
      bindings.log.push(`write ${(await bindings.find(scope))?.state}`);
      secrets[`${app}/${name}`] = values;
      return `${name}-secret`;
    },
    remove: async (app, name) => {
      bindings.log.push("remove secret");
      delete secrets[`${app}/${name}`];
    },
  });
  return {
    keycloak,
    bindings,
    activation,
    fence,
    secrets,
    capability,
    capabilities,
    failWrites: (fail: boolean) => (failWrite = fail),
    binding: () => bindings.find(scope),
    /** A fresh capability over the same state, as after a restart. */
    restarted: () =>
      new EverythingApiCapability(
        keycloak.adapter(),
        bindings,
        activation,
        endpoints,
        fence,
      ),
  };
}

/** A client an earlier version created with mappers of its own. */
function seedMapped(keycloak: FakeKeycloak) {
  return keycloak.seed(randomUUID(), {
    clientId: everythingAppClientId(owner.id),
    attributes: {
      [everythingAppClaims.app]: owner.id,
      [everythingAppClaims.owner]: owner.ownerId,
    },
    protocolMappers: [
      {
        id: randomUUID(),
        name: "Everything API audience",
        protocol: "openid-connect",
        protocolMapper: "oidc-audience-mapper",
        config: {
          "included.custom.audience": "everything-api",
          "access.token.claim": "true",
          "id.token.claim": "false",
        },
      },
      ...[
        [everythingAppClaims.app, owner.id],
        [everythingAppClaims.owner, owner.ownerId],
      ].map(([name, value]) => ({
        id: randomUUID(),
        name,
        protocol: "openid-connect",
        protocolMapper: "oidc-hardcoded-claim-mapper",
        config: {
          "claim.name": name,
          "claim.value": value,
          "jsonType.label": "String",
          "access.token.claim": "true",
          "id.token.claim": "false",
          "userinfo.token.claim": "false",
        },
      })),
    ],
  });
}

test("a reset checks the current mapped service account read-only and never follows it to a scoped binding", async () => {
  const s = setup();
  const mapped = seedMapped(s.keycloak);
  await s.capabilities.reconcile(owner, [
    "everything-api",
    "teammate-thread-reset",
  ]);
  s.keycloak.calls.length = 0;
  const token = {
    kind: "mapped",
    subject: mapped.account,
    issuedAt: 1,
  } as const;
  const check = (subject = token.subject) =>
    s.capability.currentClient(owner, { ...token, subject });
  assert.equal(await check(), true);
  assert.equal(await check("another"), false);
  assert.equal(
    await s.capability.currentClient(owner, { ...token, kind: "scoped" }),
    false,
  );
  mapped.representation.enabled = false;
  assert.equal(await check(), false);
  mapped.representation.enabled = true;
  mapped.representation.publicClient = true;
  assert.equal(await check(), false);
  mapped.representation.publicClient = false;
  mapped.accountEnabled = false;
  assert.equal(await check(), false);
  mapped.accountEnabled = true;
  mapped.accountName = "replaced";
  assert.equal(await check(), false);
  delete mapped.accountName;
  const { attributes, protocolMappers } = mapped.representation;
  mapped.representation.attributes = {
    [everythingAppClaims.app]: owner.id,
    [everythingAppClaims.owner]: "another-owner",
  };
  assert.equal(await check(), false);
  mapped.representation.attributes = attributes;
  mapped.representation.protocolMappers = [];
  assert.equal(await check(), false);
  mapped.representation.protocolMappers = protocolMappers;
  assert.equal(await check(), true);
  mapped.account = randomUUID();
  assert.equal(await check(), false);
  assert.deepEqual(s.keycloak.writes(), []);
  s.keycloak.clients.clear();
  assert.equal(await check(), false);
  s.activation.adopted = true;
  await s.bindings.reserve(scope, randomUUID());
  const scoped = { ...token, kind: "scoped", subject: "current" } as const;
  const active = () => s.capability.currentClient(owner, scoped);
  await s.bindings.pin(scope, 1, "current");
  assert.equal(await active(), false);
  await s.bindings.activate(scope, 1);
  assert.equal(await active(), true);
  assert.equal(
    await s.capability.currentClient(owner, { ...scoped, subject: "old" }),
    false,
  );
  assert.equal(await check("current"), false);
  await s.bindings.revoke(scope);
  assert.equal(await active(), false);
  await s.bindings.markDeleting(scope);
  assert.equal(await active(), false);
});

test("a first-time app waits for the activation gate before anything is reserved or created", async () => {
  const s = setup();
  s.activation.waiting = "release";
  const error = await s.capabilities
    .reconcile(owner, ["everything-api"])
    .catch((caught: unknown) => caught);
  assert.ok(error instanceof AppApiNotReadyError);
  assert.equal(error.reason, "release");
  assert.equal(error.status, 503);
  assert.equal(error.code, "APP_API_NOT_READY");
  assert.equal(await s.binding(), undefined);
  assert.deepEqual(s.keycloak.writes(), []);
  assert.deepEqual(s.secrets, {});
  for (const reason of ["reader", "backup", "scope"] as const) {
    s.activation.waiting = reason;
    await assert.rejects(s.capability.ensure(owner), { reason });
    assert.equal(await s.binding(), undefined);
    assert.deepEqual(s.keycloak.writes(), []);
  }
});

test("while a revert holds the fence, no scoped client is reserved, created, repaired, or deleted, and mapped apps are unaffected", async () => {
  const s = setup();
  s.fence.held = true;
  await assert.rejects(s.capability.ensure(owner), { reason: "revert" });
  assert.equal(await s.binding(), undefined);
  assert.deepEqual(s.keycloak.writes(), []);
  assert.equal(s.activation.issuances, 0);
  // Once released, the app's first grant runs under the fence; a later change does too.
  s.fence.held = false;
  await s.capabilities.reconcile(owner, ["everything-api"]);
  assert.equal((await s.binding())?.state, "active");
  const runs = s.fence.runs;
  s.fence.held = true;
  const writes = s.keycloak.writes().length;
  await assert.rejects(s.capability.ensure(owner), { reason: "revert" });
  await assert.rejects(s.capability.remove(owner), { reason: "revert" });
  assert.equal((await s.binding())?.state, "active");
  assert.equal(s.keycloak.writes().length, writes);
  assert.equal(s.fence.runs, runs);
  // An app whose client an earlier version made with mappers never needs the fence.
  const mapped = setup();
  seedMapped(mapped.keycloak);
  mapped.fence.held = true;
  await mapped.capability.ensure(owner);
  await mapped.capability.remove(owner);
  assert.equal(mapped.fence.runs, 0);
});

test("a first-time app gets a scoped client that is accepted only after its Secret is written", async () => {
  const s = setup();
  await s.capabilities.reconcile(owner, ["everything-api"]);
  const binding = (await s.binding())!;
  const client = s.keycloak.clients.get(binding.keycloakId!)!;
  assert.equal(binding.state, "active");
  assert.equal(binding.clientId, `everything-app-${owner.id}`);
  assert.equal(binding.subject, client.account);
  assert.equal(binding.generation, 1);
  // The gate is asked before the reservation; the Secret is written while the binding is pending.
  assert.deepEqual(s.bindings.log, [
    "requireIssuance",
    "reserve",
    "pin",
    "write pending",
    "activate",
  ]);
  assert.deepEqual(s.secrets[`${owner.id}/everything-api`], {
    EVERYTHING_API_URL: "http://everything:8080",
    EVERYTHING_CLIENT_ID: `everything-app-${owner.id}`,
    EVERYTHING_CLIENT_SECRET: client.secret,
    EVERYTHING_TOKEN_URL: "http://keycloak/token",
  });
  assert.equal(s.keycloak.sentMappers(), false);
  // Redeploying and restarting keep the same client, secret, and subject; an active client never
  // waits for the gate again, even when it would refuse a new client.
  s.activation.waiting = "reader";
  const again = await s.restarted().ensure(owner);
  assert.equal(again.EVERYTHING_CLIENT_SECRET, client.secret);
  assert.deepEqual(await s.binding(), binding);
  assert.equal(s.keycloak.clients.size, 1);
  assert.equal(s.activation.issuances, 1);
});

test("an app with a mapped client keeps it and never asks the gate or touches bindings", async () => {
  const s = setup();
  const mapped = seedMapped(s.keycloak);
  const before = structuredClone(mapped.representation.protocolMappers);
  s.activation.waiting = "release";
  await s.capabilities.reconcile(owner, ["everything-api"]);
  assert.equal(
    s.secrets[`${owner.id}/everything-api`]?.EVERYTHING_CLIENT_SECRET,
    mapped.secret,
  );
  assert.deepEqual(mapped.representation.protocolMappers, before);
  assert.equal(s.activation.issuances, 0);
  assert.deepEqual(s.bindings.bindings, []);
  assert.equal(s.keycloak.sentMappers(), false);
  // Even once the installation has adopted scoped clients.
  s.activation.adopted = true;
  await s.capability.ensure(owner);
  assert.equal(s.activation.issuances, 0);
  assert.deepEqual(s.bindings.bindings, []);
  // Turning the API off deletes the mapped client.
  await s.capabilities.reconcile(owner, []);
  assert.equal(s.keycloak.clients.has(String(mapped.representation.id)), false);
});

test("a retry after a failure at any step reuses the reserved ID and never changes the subject", async () => {
  // The create's answer is lost.
  const lost = setup();
  lost.keycloak.faults.push({
    matches: (call) => call.method === "POST",
    effect: "lose-answer",
  });
  await assert.rejects(lost.capability.ensure(owner), /fetch failed/);
  const reserved = (await lost.binding())!;
  assert.equal(reserved.state, "pending");
  await lost.capabilities.reconcile(owner, ["everything-api"]);
  assert.equal((await lost.binding())!.keycloakId, reserved.keycloakId);
  assert.equal(lost.keycloak.clients.size, 1);
  assert.equal((await lost.binding())!.state, "active");

  // The service account read fails after the client is created and linked.
  const account = setup();
  account.keycloak.faults.push({
    matches: (call) => call.path.endsWith("/service-account-user"),
    effect: 503,
  });
  await assert.rejects(account.capability.ensure(owner), {
    code: "APP_API_PROVIDER_REFUSED",
  });
  const unpinned = (await account.binding())!;
  assert.equal(unpinned.subject, null);
  await account.capabilities.reconcile(owner, ["everything-api"]);
  const done = (await account.binding())!;
  assert.equal(done.keycloakId, unpinned.keycloakId);
  assert.equal(done.state, "active");
  assert.equal(account.keycloak.clients.size, 1);

  // The Secret can't be written after the subject is pinned.
  const write = setup();
  write.failWrites(true);
  await assert.rejects(
    write.capabilities.reconcile(owner, ["everything-api"]),
    /Kubernetes is unavailable/,
  );
  const pinned = (await write.binding())!;
  assert.equal(pinned.state, "pending");
  assert.ok(pinned.subject);
  write.failWrites(false);
  await write.capabilities.reconcile(owner, ["everything-api"]);
  const active = (await write.binding())!;
  assert.equal(active.state, "active");
  assert.equal(active.subject, pinned.subject);
  assert.equal(active.keycloakId, pinned.keycloakId);
  assert.equal(write.keycloak.clients.size, 1);

  // A client whose service account was replaced under the same ID is refused, not re-pinned.
  const replaced = setup();
  await assert.rejects(
    (async () => {
      replaced.failWrites(true);
      await replaced.capabilities
        .reconcile(owner, ["everything-api"])
        .catch(() => {});
      const binding = (await replaced.binding())!;
      replaced.keycloak.clients.get(binding.keycloakId!)!.account =
        randomUUID();
      replaced.failWrites(false);
      await replaced.capabilities.reconcile(owner, ["everything-api"]);
    })(),
    { code: "APP_API_CLIENT_CHANGED" },
  );
  assert.equal((await replaced.binding())!.state, "pending");
});

test("a pending binding, such as a restored one, waits for the gate and is provisioned under its reserved ID", async () => {
  const s = setup();
  s.activation.adopted = true;
  const restored = await s.bindings.reserve(scope, randomUUID());
  s.bindings.log.splice(0);
  s.activation.waiting = "backup";
  await assert.rejects(s.capability.ensure(owner), { reason: "backup" });
  assert.deepEqual(s.keycloak.writes(), []);
  s.activation.waiting = undefined;
  await s.capabilities.reconcile(owner, ["everything-api"]);
  const binding = (await s.binding())!;
  assert.equal(binding.keycloakId, restored.keycloakId);
  assert.equal(binding.state, "active");
  assert.ok(s.keycloak.clients.has(restored.keycloakId!));
});

test("turning the API off revokes before deleting, and turning it on again gives a new client with a new identity", async () => {
  const s = setup();
  await s.capabilities.reconcile(owner, ["everything-api"]);
  const first = (await s.binding())!;
  // The release that turns the API off revokes the binding in its own transaction.
  await s.bindings.revoke(scope);
  assert.equal((await s.binding())!.state, "revoked");
  s.bindings.log.splice(0);
  await s.capabilities.reconcile(owner, []);
  assert.deepEqual(s.bindings.log, ["revoke", "discard", "remove secret"]);
  assert.equal(s.keycloak.clients.has(first.keycloakId!), false);
  assert.equal(await s.binding(), undefined);
  assert.deepEqual(s.secrets, {});
  // On again: a first grant, through the gate, with a new client.
  await s.capabilities.reconcile(owner, ["everything-api"]);
  const second = (await s.binding())!;
  assert.notEqual(second.keycloakId, first.keycloakId);
  assert.notEqual(second.subject, first.subject);
  assert.equal(second.state, "active");
});

test("a regrant while the revoked client remains deletes it before a new one is reserved", async () => {
  const s = setup();
  await s.capabilities.reconcile(owner, ["everything-api"]);
  const first = (await s.binding())!;
  await s.bindings.revoke(scope);
  s.bindings.log.splice(0);
  s.keycloak.calls.splice(0);
  await s.capabilities.reconcile(owner, ["everything-api"]);
  const second = (await s.binding())!;
  assert.equal(second.generation, 2);
  assert.notEqual(second.keycloakId, first.keycloakId);
  assert.notEqual(second.subject, first.subject);
  assert.equal(second.state, "active");
  assert.equal(s.keycloak.clients.has(first.keycloakId!), false);
  const writes = s.keycloak.writes();
  assert.ok(
    writes.indexOf(`DELETE /clients/${first.keycloakId}`) <
      writes.indexOf("POST /clients"),
  );
  assert.deepEqual(s.bindings.log.slice(0, 2), ["requireIssuance", "renew"]);
  // A regrant the gate refuses still deletes the revoked client, and leaves the binding revoked.
  await s.bindings.revoke(scope);
  s.activation.waiting = "reader";
  await assert.rejects(s.capability.ensure(owner), { reason: "reader" });
  assert.equal(s.keycloak.clients.has(second.keycloakId!), false);
  assert.equal((await s.binding())!.state, "revoked");
});

test("withdrawing does nothing before adoption, and afterwards keeps the app from ever getting a client again", async () => {
  const s = setup();
  await s.capabilities.withdraw(owner);
  assert.deepEqual(s.bindings.bindings, []);
  assert.equal(s.bindings.log.includes("markDeleting"), false);
  s.activation.adopted = true;
  await s.capabilities.withdraw(owner);
  const tombstone = (await s.binding())!;
  assert.equal(tombstone.state, "deleting");
  assert.equal(tombstone.keycloakId, null);
  assert.equal(tombstone.subject, null);
  const error = await s.capability
    .ensure(owner)
    .catch((caught: unknown) => caught);
  assert.ok(error instanceof AppApiClientDeletingError);
  assert.equal(error.code, "APP_BEING_DELETED");
  assert.equal(s.activation.issuances, 0);
  assert.deepEqual(s.keycloak.writes(), []);
});

test("a deletion that fails after the client is deleted stays a deletion: no new client, repeatable cleanup", async () => {
  const s = setup();
  await s.capabilities.reconcile(owner, ["everything-api"]);
  const active = (await s.binding())!;
  // ArtifactService.delete: withdraw first, then the reconciler's remove, then a later step fails.
  await s.capabilities.withdraw(owner);
  await s.capabilities.remove(owner);
  assert.equal(s.keycloak.clients.has(active.keycloakId!), false);
  const kept = (await s.binding())!;
  assert.equal(kept.state, "deleting");
  // Reconciliation of the app, which still exists, can't bring it back.
  await assert.rejects(
    s.capabilities.reconcile(owner, ["everything-api"]),
    AppApiClientDeletingError,
  );
  assert.equal(s.keycloak.clients.size, 0);
  // Deleting again repeats the cleanup without error and keeps the record.
  await s.capabilities.withdraw(owner);
  await s.capabilities.remove(owner);
  assert.equal((await s.binding())!.state, "deleting");
  // Only the app record's own deletion removes it.
  s.bindings.cascade(owner.id);
  assert.equal(await s.binding(), undefined);
});

test("a mapped app's deletion record keeps mapped-client cleanup and blocks a later first grant", async () => {
  const s = setup();
  const mapped = seedMapped(s.keycloak);
  s.activation.adopted = true;
  await s.capabilities.reconcile(owner, ["everything-api"]);
  await s.capabilities.withdraw(owner);
  await s.capabilities.remove(owner);
  assert.equal(s.keycloak.clients.has(String(mapped.representation.id)), false);
  const tombstone = (await s.binding())!;
  assert.equal(tombstone.state, "deleting");
  assert.equal(tombstone.keycloakId, null);
  await assert.rejects(s.capability.ensure(owner), AppApiClientDeletingError);
  assert.equal(s.keycloak.clients.size, 0);
  await s.capabilities.remove(owner);
});

test("activate accepts only a pending binding with a subject, and nothing before adoption", async () => {
  const s = setup();
  await s.capability.activate(owner);
  assert.deepEqual(s.bindings.log, []);
  s.activation.adopted = true;
  await s.bindings.reserve(scope, randomUUID());
  await assert.rejects(s.capability.activate(owner), /changed before/);
  assert.equal((await s.binding())!.state, "pending");
});
