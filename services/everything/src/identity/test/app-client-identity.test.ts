import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import {
  everythingAppAudience,
  everythingAppClaims,
  everythingAppClientId,
  type AppClientIdentity,
  type AppClientResolution,
} from "@everything/artifact-contracts/everything-api";
import { createKeycloakTokenVerifier } from "@everything/security/keycloak";
import type { Identity } from "@everything/security/identity";
import { HttpArtifactGateway } from "../../artifact/adapter/http-artifact-gateway.js";
import { appClientIdentity, appIdentity } from "../service/app-identity.js";

const issuer = "https://everything.test/auth/realms/everything";
const appId = "6f1c1f6e-8c7e-4c4b-9a43-2d8b8f7c8f11";
const otherApp = "7f1c1f6e-8c7e-4c4b-9a43-2d8b8f7c8f11";
const account = "0b4d7c1e-2f3a-4b5c-8d9e-0f1a2b3c4d5e";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });

/** Serve the signing key where the verifier fetches it, as Keycloak's JWKS endpoint does. */
const jwksServer = createServer((_request, response) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(
    JSON.stringify({
      keys: [
        {
          ...keys.publicKey.export({ format: "jwk" }),
          kid: "k",
          alg: "RS256",
          use: "sig",
        },
      ],
    }),
  );
});
await new Promise<void>((resolve) =>
  jwksServer.listen(0, "127.0.0.1", resolve),
);
after(() => jwksServer.close());
const jwksUrl = `http://127.0.0.1:${(jwksServer.address() as AddressInfo).port}/certs`;

/** Sign an RS256 token with the trusted key, or with another key to forge one. */
async function token(
  claims: Record<string, unknown>,
  forged = false,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", kid: "k", typ: "JWT" })}.${encode({
    iss: issuer,
    iat: now,
    exp: now + 300,
    typ: "Bearer",
    ...claims,
  })}`;
  const key = forged
    ? generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
    : keys.privateKey;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(key).toString("base64url")}`;
}

/** A scoped app client's token, shaped as Keycloak issues them: the app audience alone, no claims. */
const scoped = {
  sub: account,
  iat: Math.floor(Date.now() / 1000),
  aud: everythingAppAudience,
  azp: everythingAppClientId(appId),
  client_id: everythingAppClientId(appId),
  scope: everythingAppAudience,
};

/** A lookup that resolves only the one binding it holds, recording what it was asked. */
function lookup(
  binding: (AppClientIdentity & AppClientResolution) | null = {
    issuer,
    clientId: everythingAppClientId(appId),
    subject: account,
    ownerId: "owner",
    appId,
  },
) {
  const asked: AppClientIdentity[] = [];
  return {
    asked,
    resolveAppClient: async (identity: AppClientIdentity) => {
      asked.push(identity);
      return binding &&
        identity.issuer === binding.issuer &&
        identity.clientId === binding.clientId &&
        identity.subject === binding.subject
        ? { ownerId: binding.ownerId, appId: binding.appId }
        : undefined;
    },
  };
}

/** Everything's API verifier, as its composition root builds it: both audiences, appClientIdentity. */
function apiVerifier(
  resolver: Parameters<typeof appClientIdentity>[0] = lookup(),
) {
  return createKeycloakTokenVerifier({
    jwksUrl,
    issuer,
    audience: ["everything-api", everythingAppAudience],
    resolveIdentity: appClientIdentity(resolver),
  });
}

/** The single-audience verifier that password sign-in and Settings backup still use. */
const legacy = createKeycloakTokenVerifier({
  jwksUrl,
  issuer,
  audience: "everything-api",
  resolveIdentity: appIdentity,
});

test("a scoped app client's token acts for the owner its current binding names, never for its own subject", async () => {
  const resolver = lookup();
  assert.deepEqual(await apiVerifier(resolver).verify(await token(scoped)), {
    subject: "owner",
    app: appId,
    appClient: { kind: "scoped", subject: account, issuedAt: scoped.iat },
  });
  // Only the verified issuer, client, and subject are looked up; nothing else from the token.
  assert.deepEqual(resolver.asked, [
    { issuer, clientId: everythingAppClientId(appId), subject: account },
  ]);
});

test("tokens for the API's own audience resolve exactly as before, without a lookup", async () => {
  const resolver = lookup();
  const verifier = apiVerifier(resolver);
  const cases: [string, Record<string, unknown>, Identity][] = [
    [
      "a person",
      { sub: "person", aud: "everything-api", azp: "everything-web" },
      { subject: "person" },
    ],
    [
      "a person with another audience too",
      { sub: "bruno", aud: ["everything-api", "account"], azp: "web-2" },
      { subject: "bruno" },
    ],
    [
      "a mapped app client",
      {
        sub: "legacy-account",
        iat: scoped.iat,
        aud: "everything-api",
        azp: everythingAppClientId(appId),
        [everythingAppClaims.owner]: "owner",
        [everythingAppClaims.app]: appId,
      },
      { subject: "owner", app: appId },
    ],
  ];
  for (const [label, claims, expected] of cases) {
    const signed = await token(claims);
    const resolved = await verifier.verify(signed);
    assert.deepEqual(
      resolved,
      expected.app
        ? {
            ...expected,
            appClient: {
              kind: "mapped",
              subject: claims.sub,
              issuedAt: claims.iat,
            },
          }
        : expected,
      label,
    );
    assert.deepEqual(await legacy.verify(signed), expected, label);
  }
  // What the single-audience verifier refused is still refused, and never reaches the lookup.
  for (const [label, claims] of [
    [
      "an app client without signed claims: no fallback to a person",
      { sub: "x", aud: "everything-api", azp: everythingAppClientId(appId) },
    ],
    [
      "a person's client with an owner claim",
      {
        sub: "x",
        aud: "everything-api",
        azp: "everything-web",
        [everythingAppClaims.owner]: "owner",
      },
    ],
    [
      "a mapped client whose claims name another app",
      {
        sub: "x",
        aud: "everything-api",
        azp: everythingAppClientId(appId),
        [everythingAppClaims.owner]: "owner",
        [everythingAppClaims.app]: otherApp,
      },
    ],
  ] as const) {
    const signed = await token(claims);
    await assert.rejects(legacy.verify(signed), Error, label);
    await assert.rejects(verifier.verify(signed), Error, label);
  }
  assert.deepEqual(resolver.asked, []);
});

test("the single-audience verifier refuses every token for the app client audience", async () => {
  for (const claims of [
    scoped,
    { ...scoped, aud: [everythingAppAudience, "account"] },
    {
      ...scoped,
      [everythingAppClaims.owner]: "owner",
      [everythingAppClaims.app]: appId,
    },
  ])
    await assert.rejects(legacy.verify(await token(claims)));
});

test("an app client token is refused, never treated as a person, unless its exact binding is current", async () => {
  const refusals: [
    string,
    Record<string, unknown>,
    ReturnType<typeof lookup>?,
  ][] = [
    ["no binding", scoped, lookup(null)],
    [
      "another subject",
      { ...scoped, sub: "0b4d7c1e-0000-4b5c-8d9e-0f1a2b3c4d5e" },
    ],
    [
      "another app's client",
      { ...scoped, azp: everythingAppClientId(otherApp) },
    ],
    [
      "a binding for another app",
      scoped,
      lookup({
        issuer,
        clientId: everythingAppClientId(appId),
        subject: account,
        ownerId: "owner",
        appId: otherApp,
      }),
    ],
    [
      "a blank owner",
      scoped,
      lookup({
        issuer,
        clientId: everythingAppClientId(appId),
        subject: account,
        ownerId: " ",
        appId,
      }),
    ],
    [
      "the API audience too",
      { ...scoped, aud: [everythingAppAudience, "everything-api"] },
    ],
    [
      "the artifact audience too",
      { ...scoped, aud: [everythingAppAudience, "everything-artifact"] },
    ],
    [
      "the admin API audience too",
      { ...scoped, aud: [everythingAppAudience, "realm-management"] },
    ],
    [
      "a signed owner claim",
      { ...scoped, [everythingAppClaims.owner]: "intruder" },
    ],
    ["a signed app claim", { ...scoped, [everythingAppClaims.app]: appId }],
    ["no authorized party", { ...scoped, azp: undefined }],
    ["a malformed client", { ...scoped, azp: "everything-app-not-a-uuid" }],
    ["another audience only", { ...scoped, aud: "another-api" }],
    [
      "another issuer",
      { ...scoped, iss: "https://elsewhere.test/auth/realms/everything" },
    ],
    ["an ID token", { ...scoped, typ: "ID" }],
    [
      "an expired token",
      { ...scoped, exp: Math.floor(Date.now() / 1000) - 60 },
    ],
  ];
  for (const [label, claims, resolver] of refusals)
    await assert.rejects(
      apiVerifier(resolver).verify(await token(claims)),
      Error,
      label,
    );
  await assert.rejects(apiVerifier().verify(await token(scoped, true)));
});

test("an unrelated client that got the app client scope as a default scope is refused, even with a matching subject", async () => {
  // Anyone who may manage clients can link the realm's app client scope to another client, so the
  // audience alone proves nothing: only an app client named by an active binding is accepted.
  for (const azp of [
    "everything-web",
    "everything-artifact-client",
    "everything-app-provisioner",
    "some-confidential-client",
  ]) {
    const resolver = lookup();
    await assert.rejects(
      apiVerifier(resolver).verify(await token({ ...scoped, azp })),
      /Invalid app identity/,
      azp,
    );
    assert.deepEqual(resolver.asked, [], azp);
  }
});

test("only verified tokens reach the lookup", async () => {
  const resolver = lookup();
  const verifier = apiVerifier(resolver);
  for (const claims of [
    { ...scoped, iss: "https://elsewhere.test/auth/realms/everything" },
    { ...scoped, exp: Math.floor(Date.now() / 1000) - 60 },
    { ...scoped, typ: "ID" },
    { ...scoped, aud: "another-api" },
  ])
    await assert.rejects(verifier.verify(await token(claims)));
  await assert.rejects(verifier.verify(await token(scoped, true)));
  assert.deepEqual(resolver.asked, []);
});

test("a lookup that fails refuses the token instead of falling back", async () => {
  const unavailable = {
    resolveAppClient: async () => {
      throw new Error("The apps service failed (503).");
    },
  };
  const verifier = apiVerifier(unavailable);
  await assert.rejects(verifier.verify(await token(scoped)), /503/);
  // People are unaffected: their tokens never reach the lookup.
  assert.deepEqual(
    await verifier.verify(
      await token({
        sub: "person",
        aud: "everything-api",
        azp: "everything-web",
      }),
    ),
    { subject: "person" },
  );
});

/** A gateway whose transport records each request and answers with `answer()`. */
function gatewayWith(answer: (init: RequestInit) => Promise<Response>) {
  const requests: { url: string; init: RequestInit }[] = [];
  const gateway = new HttpArtifactGateway(
    {
      url: "http://artifact:8081",
      hostUrl: "http://artifact.test:8080",
      publicAppsHostUrl: "http://public-apps.test:8082",
    },
    { token: async () => "service-token" },
    async (url, init = {}) => {
      requests.push({ url: String(url), init });
      return answer(init);
    },
  );
  return { gateway, requests };
}

const identity = {
  issuer,
  clientId: everythingAppClientId(appId),
  subject: account,
};

test("the gateway resolves with its own service token, sends only the verified fields, and maps answers", async () => {
  let answer: Response = Response.json({ ownerId: "owner", appId, extra: "x" });
  const { gateway, requests } = gatewayWith(async () => answer);
  assert.deepEqual(await gateway.resolveAppClient(identity), {
    ownerId: "owner",
    appId,
  });
  const [request] = requests;
  assert.equal(
    request!.url,
    "http://artifact:8081/internal/v1/app-clients/resolution",
  );
  assert.equal(request!.init.method, "POST");
  const headers = new Headers(request!.init.headers);
  assert.equal(headers.get("authorization"), "Bearer service-token");
  assert.equal(headers.get("x-everything-actor-id"), null);
  assert.equal(headers.get("x-everything-actor-name"), null);
  assert.deepEqual(JSON.parse(String(request!.init.body)), identity);
  // The app's own token is never forwarded: the body is exactly the three verified fields above,
  // and the only credential is the service's own.
  assert.equal(request!.init.redirect, "error");
  assert.ok(request!.init.signal instanceof AbortSignal);
  answer = Response.json(
    { code: "APP_CLIENT_UNKNOWN", message: "x" },
    { status: 404 },
  );
  assert.equal(await gateway.resolveAppClient(identity), undefined);
  answer = Response.json({ code: "INTERNAL_ERROR" }, { status: 500 });
  await assert.rejects(gateway.resolveAppClient(identity), { status: 500 });
  answer = Response.json({ code: "APP_STORAGE_HELD" }, { status: 503 });
  await assert.rejects(gateway.resolveAppClient(identity), { status: 503 });
  for (const malformed of [
    { ownerId: 7, appId },
    { ownerId: "owner" },
    { appId },
    null,
  ]) {
    answer = Response.json(malformed);
    assert.equal(
      await gateway.resolveAppClient(identity),
      undefined,
      JSON.stringify(malformed),
    );
  }
});

test("a resolution that does not answer is abandoned after about five seconds and refuses the token", async () => {
  const { gateway } = gatewayWith(
    (init) =>
      new Promise<Response>((_resolve, reject) =>
        init.signal!.addEventListener("abort", () =>
          reject(init.signal!.reason),
        ),
      ),
  );
  const started = performance.now();
  await assert.rejects(gateway.resolveAppClient(identity));
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 4500 && elapsed < 8000, `aborted after ${elapsed} ms`);
  // Through the verifier, the stalled lookup refuses the token rather than accepting it.
  const verifier = apiVerifier(gateway);
  await assert.rejects(verifier.verify(await token(scoped)));
});
