import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  everythingAppClaims,
  everythingAppClientId,
} from "@everything/artifact-contracts/everything-api";
import {
  AppApiClientChangedError,
  AppApiClientConflictError,
  AppApiNotReadyError,
  AppApiProviderRefusedError,
} from "../error/app-api-client-errors.js";
import { FakeKeycloak } from "./keycloak-fixture.js";

const appId = "6f1c1f6e-8c7e-4c4b-9a43-2d8b8f7c8f11";
const clientId = everythingAppClientId(appId);

/** A first request for the app's scoped client, under a freshly reserved Keycloak ID. */
function request(
  overrides: Partial<{ ownerId: string; subject: string | null }> = {},
) {
  return {
    appId,
    ownerId: "owner",
    keycloakId: randomUUID(),
    subject: null,
    ...overrides,
  };
}

/** Whether the service account or the secret was read. */
function readCredentials(keycloak: FakeKeycloak): boolean {
  return keycloak.calls.some(
    (call) =>
      call.path.endsWith("/service-account-user") ||
      call.path.endsWith("/client-secret"),
  );
}

test("a new app's client is created under its reserved ID without mappers, linked to the app API scope, and checked before its secret is read", async () => {
  const keycloak = new FakeKeycloak();
  const wanted = request();
  const client = await keycloak.adapter().provisionScoped(wanted);
  const stored = keycloak.clients.get(wanted.keycloakId)!;
  assert.deepEqual(client, {
    clientId,
    clientSecret: stored.secret,
    subject: stored.account,
  });
  const create = keycloak.calls.find((call) => call.method === "POST")!;
  assert.equal(create.body!.id, wanted.keycloakId);
  assert.equal(Object.hasOwn(create.body!, "protocolMappers"), false);
  assert.deepEqual(create.body!.defaultClientScopes, ["basic"]);
  assert.deepEqual(create.body!.optionalClientScopes, []);
  assert.equal(keycloak.sentMappers(), false);
  assert.deepEqual(
    [...stored.defaults].map(
      (id) => keycloak.scopes.find((scope) => scope.id === id)!.name,
    ),
    ["basic", "service_account", "everything-app-api"],
  );
  const representation = stored.representation;
  for (const [flag, value] of Object.entries({
    enabled: true,
    publicClient: false,
    bearerOnly: false,
    consentRequired: false,
    serviceAccountsEnabled: true,
    standardFlowEnabled: false,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    fullScopeAllowed: false,
  }))
    assert.equal(representation[flag], value, flag);
  assert.deepEqual(representation.redirectUris, []);
  assert.deepEqual(representation.webOrigins, []);
  assert.deepEqual(representation.attributes, {
    [everythingAppClaims.app]: appId,
    [everythingAppClaims.owner]: "owner",
    "access.token.lifespan": "300",
    "client_credentials.use_refresh_token": "false",
    "standard.token.exchange.enabled": "false",
    "oauth2.device.authorization.grant.enabled": "false",
    "oidc.ciba.grant.enabled": "false",
  });
  // The scope is checked before the client is created; the service account and the secret are read
  // only after the client and its scopes are read back.
  const order = keycloak.calls.map((call) => `${call.method} ${call.path}`);
  const at = (entry: string) => order.findIndex((call) => call === entry);
  const id = wanted.keycloakId;
  assert.ok(at("GET /client-scopes") >= 0);
  assert.ok(at("GET /client-scopes") < at("POST /clients"));
  assert.ok(
    at(
      `PUT /clients/${id}/default-client-scopes/${keycloak.scope("everything-app-api").id}`,
    ) < at(`GET /clients/${id}/scope-mappings`),
  );
  assert.ok(
    at(`GET /clients/${id}/scope-mappings`) <
      at(`GET /clients/${id}/service-account-user`),
  );
  assert.equal(order.at(-1), `GET /clients/${id}/client-secret`);
});

test("repairing a scoped client keeps its secret and identity, sends no mappers, and refuses a changed service account", async () => {
  const keycloak = new FakeKeycloak();
  const adapter = keycloak.adapter();
  const wanted = request();
  const first = await adapter.provisionScoped(wanted);
  keycloak.calls.splice(0);
  // Drift an ordinary administrator could cause is repaired by the update.
  keycloak.clients.get(
    wanted.keycloakId,
  )!.representation.directAccessGrantsEnabled = true;
  const again = await adapter.provisionScoped({
    ...wanted,
    subject: first.subject,
  });
  assert.deepEqual(again, first);
  assert.equal(
    keycloak.calls.some((call) => call.method === "POST"),
    false,
  );
  assert.equal(keycloak.sentMappers(), false);
  assert.equal(
    keycloak.clients.get(wanted.keycloakId)!.representation
      .directAccessGrantsEnabled,
    false,
  );
  keycloak.calls.splice(0);
  await assert.rejects(
    adapter.provisionScoped({ ...wanted, subject: randomUUID() }),
    AppApiClientChangedError,
  );
  assert.equal(
    keycloak.calls.some((call) => call.path.endsWith("/client-secret")),
    false,
  );
  // A service account named for another client is refused the same way.
  const renamed = new FakeKeycloak();
  const other = request();
  await renamed.adapter().provisionScoped(other);
  renamed.clients.get(other.keycloakId)!.accountName =
    "service-account-everything-web";
  renamed.calls.splice(0);
  await assert.rejects(
    renamed.adapter().provisionScoped(other),
    AppApiClientChangedError,
  );
  assert.equal(
    renamed.calls.some((call) => call.path.endsWith("/client-secret")),
    false,
  );
});

test("a lost create answer is retried under the same reserved ID, never as a second client", async () => {
  const keycloak = new FakeKeycloak();
  const adapter = keycloak.adapter();
  const wanted = request();
  keycloak.faults.push({
    matches: (call) => call.method === "POST",
    effect: "lose-answer",
  });
  await assert.rejects(adapter.provisionScoped(wanted), /fetch failed/);
  assert.equal(keycloak.clients.size, 1);
  const client = await adapter.provisionScoped(wanted);
  assert.equal(keycloak.clients.size, 1);
  assert.equal(
    keycloak.calls.filter((call) => call.method === "POST").length,
    1,
  );
  assert.equal(
    client.subject,
    keycloak.clients.get(wanted.keycloakId)!.account,
  );
});

test("a client that already has the app's client ID under another ID is never adopted", async () => {
  const keycloak = new FakeKeycloak();
  const foreign = keycloak.seed(randomUUID(), {
    clientId,
    attributes: {
      [everythingAppClaims.app]: appId,
      [everythingAppClaims.owner]: "owner",
    },
  });
  const before = structuredClone(foreign.representation);
  const error = await keycloak
    .adapter()
    .provisionScoped(request())
    .catch((caught: unknown) => caught);
  assert.ok(error instanceof AppApiClientConflictError);
  assert.equal(error.status, 409);
  assert.equal(error.code, "APP_API_CLIENT_CONFLICT");
  assert.deepEqual(keycloak.writes(), ["POST /clients"]);
  assert.deepEqual(foreign.representation, before);
});

test("a client under the reserved ID that is not exactly this app's is refused before any change", async () => {
  const cases: [string, () => Record<string, unknown>][] = [
    [
      "another client ID",
      () => ({
        clientId: "everything-web",
        attributes: {
          [everythingAppClaims.app]: appId,
          [everythingAppClaims.owner]: "owner",
        },
      }),
    ],
    [
      "another owner's marker",
      () => ({
        clientId,
        attributes: {
          [everythingAppClaims.app]: appId,
          [everythingAppClaims.owner]: "intruder",
        },
      }),
    ],
    [
      "another app's marker",
      () => ({
        clientId,
        attributes: {
          [everythingAppClaims.app]: randomUUID(),
          [everythingAppClaims.owner]: "owner",
        },
      }),
    ],
    [
      "protocol mappers of its own",
      () => ({
        clientId,
        attributes: {
          [everythingAppClaims.app]: appId,
          [everythingAppClaims.owner]: "owner",
        },
        protocolMappers: [
          {
            name: "x",
            protocol: "openid-connect",
            protocolMapper: "oidc-hardcoded-claim-mapper",
            config: {},
          },
        ],
      }),
    ],
  ];
  for (const [label, representation] of cases) {
    const keycloak = new FakeKeycloak();
    const wanted = request();
    keycloak.seed(wanted.keycloakId, representation());
    await assert.rejects(
      keycloak.adapter().provisionScoped(wanted),
      AppApiClientChangedError,
      label,
    );
    assert.deepEqual(keycloak.writes(), [], label);
  }
});

test("an app API scope that is missing or means more than the audience blocks provisioning before any client write", async () => {
  type Config = Record<string, string>;
  const mapper = (k: FakeKeycloak) =>
    k.scope("everything-app-api").protocolMappers[0]!.config as Config;
  const changes: [string, (keycloak: FakeKeycloak) => void][] = [
    [
      "missing",
      (k) =>
        k.scopes.splice(k.scopes.indexOf(k.scope("everything-app-api")), 1),
    ],
    ["duplicated", (k) => k.addScope("everything-app-api", [])],
    [
      "another audience",
      (k) => (mapper(k)["included.custom.audience"] = "everything-api"),
    ],
    ["also in ID tokens", (k) => (mapper(k)["id.token.claim"] = "true")],
    [
      "also in introspection",
      (k) => (mapper(k)["introspection.token.claim"] = "true"),
    ],
    [
      "another mapper type",
      (k) =>
        (k.scope("everything-app-api").protocolMappers[0]!.protocolMapper =
          "oidc-hardcoded-claim-mapper"),
    ],
    [
      "an extra mapper",
      (k) =>
        k.scope("everything-app-api").protocolMappers.push({
          name: everythingAppClaims.owner,
          protocol: "openid-connect",
          protocolMapper: "oidc-hardcoded-claim-mapper",
          config: {
            "claim.name": everythingAppClaims.owner,
            "claim.value": "x",
          },
        }),
    ],
    ["no mapper", (k) => k.scope("everything-app-api").protocolMappers.pop()],
    [
      "a realm role mapping",
      (k) =>
        (k.scope("everything-app-api").roles = {
          realmMappings: [{ name: "admin" }],
        }),
    ],
    [
      "a client role mapping",
      (k) =>
        (k.scope("everything-app-api").roles = {
          clientMappings: { "realm-management": { mappings: [{}] } },
        }),
    ],
    [
      "a realm default",
      (k) => k.realmDefaults.add(k.scope("everything-app-api").id),
    ],
    [
      "a realm default-optional",
      (k) => k.realmOptional.add(k.scope("everything-app-api").id),
    ],
    [
      "another protocol",
      (k) => (k.scope("everything-app-api").protocol = "saml"),
    ],
  ];
  for (const [label, change] of changes) {
    const keycloak = new FakeKeycloak();
    change(keycloak);
    const error = await keycloak
      .adapter()
      .provisionScoped(request())
      .catch((caught: unknown) => caught);
    assert.ok(error instanceof AppApiNotReadyError, label);
    assert.equal(error.reason, "scope", label);
    assert.equal(error.status, 503, label);
    assert.deepEqual(keycloak.writes(), [], label);
    await assert.rejects(
      keycloak.adapter().requireAppApiScope(),
      AppApiNotReadyError,
      label,
    );
  }
  // The installed scope itself passes.
  await new FakeKeycloak().adapter().requireAppApiScope();
});

test("a scoped client whose settings or scopes differ after repair is refused before its service account or secret is read", async () => {
  const changes: [string, (keycloak: FakeKeycloak, id: string) => void][] = [
    [
      "an extra default scope",
      (k, id) => k.clients.get(id)!.defaults.add(k.scope("roles").id),
    ],
    [
      "the admin API scope",
      (k, id) => k.clients.get(id)!.defaults.add(k.scope("kc-admin-api").id),
    ],
    [
      "a missing default scope",
      (k, id) => k.clients.get(id)!.defaults.delete(k.scope("basic").id),
    ],
    [
      "an optional scope",
      (k, id) => k.clients.get(id)!.optional.add(k.scope("roles").id),
    ],
    [
      "a realm role scope",
      (k, id) =>
        (k.clients.get(id)!.roles = { realmMappings: [{ name: "admin" }] }),
    ],
    [
      "a client role scope",
      (k, id) =>
        (k.clients.get(id)!.roles = {
          clientMappings: { "realm-management": {} },
        }),
    ],
  ];
  for (const [label, change] of changes) {
    const keycloak = new FakeKeycloak();
    const adapter = keycloak.adapter();
    const wanted = request();
    const first = await adapter.provisionScoped(wanted);
    change(keycloak, wanted.keycloakId);
    keycloak.calls.splice(0);
    await assert.rejects(
      adapter.provisionScoped({ ...wanted, subject: first.subject }),
      AppApiClientChangedError,
      label,
    );
    assert.equal(readCredentials(keycloak), false, label);
  }
  // An update Keycloak doesn't apply leaves a setting or attribute the check refuses.
  const unrepaired: [string, (client: Record<string, unknown>) => void][] = [
    ["full scope", (c) => (c.fullScopeAllowed = true)],
    ["a public client", (c) => (c.publicClient = true)],
    ["a redirect URI", (c) => (c.redirectUris = ["https://evil.example/*"])],
    ["a web origin", (c) => (c.webOrigins = ["+"])],
    ["disabled service account", (c) => (c.serviceAccountsEnabled = false)],
    [
      "token exchange",
      (c) =>
        ((c.attributes as Record<string, string>)[
          "standard.token.exchange.enabled"
        ] = "true"),
    ],
    [
      "a longer token lifespan",
      (c) =>
        ((c.attributes as Record<string, string>)["access.token.lifespan"] =
          "86400"),
    ],
    [
      "refresh tokens",
      (c) =>
        ((c.attributes as Record<string, string>)[
          "client_credentials.use_refresh_token"
        ] = "true"),
    ],
  ];
  for (const [label, change] of unrepaired) {
    const keycloak = new FakeKeycloak();
    const adapter = keycloak.adapter();
    const wanted = request();
    const first = await adapter.provisionScoped(wanted);
    change(keycloak.clients.get(wanted.keycloakId)!.representation);
    keycloak.faults.push({
      matches: (call) =>
        call.method === "PUT" && call.path === `/clients/${wanted.keycloakId}`,
      effect: 204,
    });
    keycloak.calls.splice(0);
    await assert.rejects(
      adapter.provisionScoped({ ...wanted, subject: first.subject }),
      AppApiClientChangedError,
      label,
    );
    assert.equal(readCredentials(keycloak), false, label);
  }
});

test("removing a scoped client deletes only the client under its reserved ID while it still has the app's client ID", async () => {
  const keycloak = new FakeKeycloak();
  const adapter = keycloak.adapter();
  const wanted = request();
  await adapter.provisionScoped(wanted);
  const other = keycloak.seed(randomUUID(), { clientId: "everything-web" });
  await adapter.removeScoped(appId, wanted.keycloakId);
  await adapter.removeScoped(appId, wanted.keycloakId);
  assert.equal(keycloak.clients.has(wanted.keycloakId), false);
  assert.equal(keycloak.clients.size, 1);
  await assert.rejects(
    adapter.removeScoped(appId, String(other.representation.id)),
    AppApiClientChangedError,
  );
  assert.equal(keycloak.clients.size, 1);
  assert.equal(keycloak.sentMappers(), false);
});

test("scoped clients are listed across pages by Keycloak and client ID, and only mapperless app-shaped ones are listed", async () => {
  const keycloak = new FakeKeycloak();
  for (let index = 0; index < 150; index++)
    keycloak.seed(randomUUID(), {
      clientId: everythingAppClientId(randomUUID()),
    });
  for (let index = 0; index < 30; index++)
    keycloak.seed(randomUUID(), {
      clientId: everythingAppClientId(randomUUID()),
      protocolMappers: [{ name: "Everything API audience" }],
    });
  keycloak.seed(randomUUID(), { clientId: "everything-app-provisioner" });
  keycloak.seed(randomUUID(), { clientId: "everything-app-not-a-uuid" });
  keycloak.seed(randomUUID(), { clientId: "everything-web" });
  keycloak.seed(randomUUID(), {
    clientId: everythingAppClientId(randomUUID()),
    protocolMappers: [],
  });
  const listed = await keycloak.adapter().scopedClients();
  assert.equal(listed.length, 151);
  for (const client of listed)
    assert.equal(
      keycloak.clients.get(client.id)?.representation.clientId,
      client.clientId,
    );
  const pages = keycloak.calls.filter(
    (call) => call.method === "GET" && call.path.startsWith("/clients?"),
  );
  assert.equal(pages.length, 2);
  for (const page of pages) {
    const query = new URLSearchParams(page.path.split("?")[1]);
    assert.equal(query.get("search"), "true");
    assert.equal(query.get("clientId"), "everything-app-");
  }
  assert.deepEqual(keycloak.writes(), []);
  assert.deepEqual(await new FakeKeycloak().adapter().scopedClients(), []);
});

test("provider failures in the scoped path report only a status", async () => {
  const keycloak = new FakeKeycloak();
  keycloak.faults.push({
    matches: (call) => call.method === "POST",
    effect: 403,
  });
  const error = await keycloak
    .adapter()
    .provisionScoped(request())
    .catch((caught: unknown) => caught);
  assert.ok(error instanceof AppApiProviderRefusedError);
  assert.equal(error.providerStatus, 403);
  assert.match(error.message, /\(403\)/);
  await assert.rejects(
    keycloak.adapter().provisionScoped(request({ ownerId: " " })),
    { message: "An app client requires an owner" },
  );
});
