import assert from "node:assert/strict";
import { test } from "node:test";
import type { FastifyInstance } from "fastify";
import type { AppClientIdentity } from "@everything/artifact-contracts/everything-api";
import type { ArtifactLifecycleService } from "../../artifact/service/artifact-lifecycle-service.js";
import type { ArtifactService } from "../../artifact/service/artifact-service.js";
import type { ArtifactVisibilityService } from "../../artifact/service/artifact-visibility-service.js";
import { ArtifactLock } from "../../artifact/service/artifact-lock.js";
import { ThreadResetPermission } from "../../artifact/service/thread-reset-permission.js";
import {
  ada,
  MemoryArtifacts,
  MemoryDeployments,
} from "../../artifact/test/artifact-fixture.js";
import { defaultDeploymentSettings } from "@everything/artifact-contracts";
import { createInternalApplication } from "../../application/factory/internal-application.js";
import { PeerReleaseCommitment } from "../../backup/adapter/peer-release-commitment.js";
import type { ContentStore } from "../../content/interface/content-store.js";
import type { AppCredentials } from "../../credential/service/app-credentials.js";
import type { CredentialDistribution } from "../../credential/service/credential-distribution.js";
import type { DeploymentService } from "../../deployment/service/deployment-service.js";
import type { BuildService } from "../../image/service/build-service.js";
import type { RevisionService } from "../../revision/service/revision-service.js";
import type { ViewAccess } from "../../viewing/service/view-access.js";
import type { ViewPasses } from "../../viewing/service/view-passes.js";
import { HttpScopedClientReader } from "../adapter/http-scoped-client-reader.js";
import { onlyClient } from "../handler/resolver-caller.js";

const appId = "6f1c1f6e-8c7e-4c4b-9a43-2d8b8f7c8f11";
const identity = {
  issuer: "https://everything.test/auth/realms/everything",
  clientId: `everything-app-${appId}`,
  subject: "service-account-subject",
};

/**
 * The internal API with two callers: an ordinary service token ("service"), accepted by the main
 * verifier, and Everything's own service client ("everything"), accepted only by the resolution
 * verifier, as the composition root wires them; plus the backup identity's token when given.
 */
async function application(
  context: { after: (cleanup: () => Promise<void>) => void },
  options: { backupToken?: string; committed?: boolean } = {},
) {
  const asked: AppClientIdentity[] = [];
  const artifacts = new MemoryArtifacts();
  const deployments = new MemoryDeployments();
  artifacts.add("dynamic", "planner", {
    id: appId,
    release: 2,
    liveDeployment: 2,
    running: true,
  });
  await deployments.create(
    { ownerId: "owner", artifactId: appId },
    {
      ...defaultDeploymentSettings,
      release: 2,
      build: 1,
      author: ada,
      imageDigest: "digest",
      capabilities: ["everything-api", "teammate-thread-reset"],
    },
  );
  const app: FastifyInstance = await createInternalApplication({
    verifier: {
      verify: async (token) => {
        if (token !== "service") throw new Error("invalid");
        return { subject: "service" };
      },
    },
    appClients: {
      verifier: {
        verify: async (token) => {
          if (token !== "everything") throw new Error("invalid");
          return { subject: "everything" };
        },
      },
      resolutions: {
        resolve: async (request) => {
          asked.push(request);
          return request.subject === identity.subject
            ? { ownerId: "owner", appId }
            : undefined;
        },
      },
    },
    ...(options.backupToken
      ? {
          backupAdoption: {
            token: options.backupToken,
            release: { committed: async () => options.committed ?? false },
          },
        }
      : {}),
    artifacts: {} as ArtifactService,
    lifecycle: {} as ArtifactLifecycleService,
    visibility: {} as ArtifactVisibilityService,
    threadReset: new ThreadResetPermission(
      artifacts,
      deployments,
      {
        currentClient: async (_app, client) =>
          client.subject === identity.subject,
      },
      { isReleaseRunning: async () => true },
      new ArtifactLock(),
    ),
    revisions: {} as RevisionService,
    builds: {} as BuildService,
    deployments: {} as DeploymentService,
    credentials: {} as AppCredentials,
    distribution: {} as CredentialDistribution,
    content: {} as ContentStore,
    access: {} as ViewAccess,
    passes: {} as ViewPasses,
    apiKeys: { reveal: async () => ({ apiKey: "unused" }) },
    readiness: async () => {},
  });
  context.after(() => app.close());
  return { app, asked };
}

test("the reset decision and check are restricted to Everything's service and strict owner/app inputs", async (context) => {
  const { app } = await application(context);
  const path = `/internal/v1/owners/owner/artifacts/${appId}/thread-reset`;
  const headers = {
    authorization: "Bearer everything",
    "x-everything-actor-id": "owner",
    "x-everything-actor-name": "You",
  };
  const change = {
    method: "PUT" as const,
    url: path,
    headers,
    payload: { release: 2, allowed: true },
  };
  const check = {
    method: "POST" as const,
    url: path + "/check",
    headers,
    payload: {
      kind: "scoped",
      subject: identity.subject,
      issuedAt: Math.floor(Date.now() / 1000),
    },
  };
  for (const request of [change, check]) {
    for (const authorization of ["Bearer service", "Bearer forged", ""])
      assert.equal(
        (
          await app.inject({
            ...request,
            headers: { ...headers, authorization },
          })
        ).statusCode,
        401,
      );
    assert.equal(
      (
        await app.inject({
          ...request,
          url: request.url.replace(appId, "planner"),
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await app.inject({
          ...request,
          payload: { ...request.payload, ownerId: "owner" },
        })
      ).statusCode,
      400,
    );
  }
  assert.equal(
    (
      await app.inject({
        ...change,
        headers: { ...headers, "x-everything-actor-id": "teammate" },
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await app.inject({
        ...change,
        url: path.replace("/owner/", "/other/"),
        headers: { ...headers, "x-everything-actor-id": "other" },
      })
    ).statusCode,
    404,
  );
  assert.equal(
    (await app.inject({ ...change, payload: { release: 1, allowed: true } }))
      .statusCode,
    409,
  );
  assert.deepEqual((await app.inject(check)).json(), { allowed: false });
  assert.equal((await app.inject(change)).statusCode, 204);
  const accepted = await app.inject(check);
  assert.equal(accepted.headers["cache-control"], "no-store");
  assert.deepEqual(accepted.json(), { allowed: true });
  assert.equal(
    (await app.inject({ ...change, payload: { release: 2, allowed: false } }))
      .statusCode,
    204,
  );
  assert.deepEqual((await app.inject(check)).json(), { allowed: false });
});

test("only Everything's own service client resolves app clients, and unknown clients all look alike", async (context) => {
  const { app, asked } = await application(context);
  const resolve = (token: string | undefined, payload: unknown) =>
    app.inject({
      method: "POST",
      url: "/internal/v1/app-clients/resolution",
      headers: token ? { authorization: `Bearer ${token}` } : {},
      payload: payload as object,
    });
  const resolved = await resolve("everything", identity);
  assert.equal(resolved.statusCode, 200);
  assert.deepEqual(resolved.json(), { ownerId: "owner", appId });
  assert.equal(resolved.headers["cache-control"], "no-store");
  // Any other service token, or none, is refused before the lookup.
  for (const token of ["service", undefined, "forged"])
    assert.equal((await resolve(token, identity)).statusCode, 401, token);
  // The resolution caller can reach nothing else.
  assert.equal(
    (
      await app.inject({
        url: "/internal/v1/owners/owner/artifacts",
        headers: { authorization: "Bearer everything" },
      })
    ).statusCode,
    401,
  );
  // Requests name only the verified token fields, never an owner or app.
  for (const payload of [
    { ...identity, ownerId: "intruder" },
    { ...identity, clientId: "everything-web" },
    { ...identity, clientId: `everything-app-${appId}x` },
    { ...identity, subject: "" },
    { issuer: identity.issuer, clientId: identity.clientId },
  ])
    assert.equal((await resolve("everything", payload)).statusCode, 400);
  const unknown = await resolve("everything", {
    ...identity,
    subject: "other",
  });
  assert.equal(unknown.statusCode, 404);
  assert.equal(unknown.json().code, "APP_CLIENT_UNKNOWN");
  assert.equal(asked.length, 2);
});

test("the backup identity alone asks whether a restore may adopt the table, and learns only a boolean", async (context) => {
  const without = await application(context);
  assert.equal(
    (
      await without.app.inject({
        method: "POST",
        url: "/internal/backup/v1/app-api/commitment",
        headers: { authorization: "Bearer backup-token" },
      })
    ).statusCode,
    404,
  );
  for (const committed of [true, false]) {
    const { app } = await application(context, {
      backupToken: "backup-token",
      committed,
    });
    const answer = await app.inject({
      method: "POST",
      url: "/internal/backup/v1/app-api/commitment",
      headers: { authorization: "Bearer backup-token" },
    });
    assert.equal(answer.statusCode, 200);
    assert.deepEqual(answer.json(), { committed });
    assert.equal(answer.headers["cache-control"], "no-store");
    for (const authorization of ["Bearer service", "Bearer backup-tokens", ""])
      assert.equal(
        (
          await app.inject({
            method: "POST",
            url: "/internal/backup/v1/app-api/commitment",
            headers: authorization ? { authorization } : {},
          })
        ).statusCode,
        403,
      );
  }
});

test("the backup owner's commitment client trusts only an exact yes", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const answering = (status: number, body: string) =>
    (async (url, init) => {
      seen.push({ url: String(url), init: init! });
      return new Response(body, { status });
    }) as typeof fetch;
  const ask = (fetcher: typeof fetch) =>
    new PeerReleaseCommitment(
      "http://artifact:8081",
      "peer-token",
      fetcher,
    ).committed();
  assert.equal(await ask(answering(200, '{"committed":true}')), true);
  assert.equal(
    seen[0]!.url,
    "http://artifact:8081/internal/backup/v1/app-api/commitment",
  );
  assert.equal(seen[0]!.init.method, "POST");
  assert.equal(seen[0]!.init.redirect, "error");
  assert.equal(
    new Headers(seen[0]!.init.headers).get("authorization"),
    "Bearer peer-token",
  );
  for (const [status, body] of [
    [200, '{"committed":false}'],
    [200, '{"committed":"true"}'],
    [200, '{"committed":true,"chart":"everything-1"}'],
    [200, "true"],
    [200, "not json"],
    [200, `{"committed":true${" ".repeat(300)}}`],
    [403, '{"committed":true}'],
    [503, ""],
  ] as const)
    assert.equal(
      await ask(answering(status, body)),
      false,
      `${status} ${body}`,
    );
  assert.equal(
    await ask(async () => {
      throw new TypeError("fetch failed");
    }),
    false,
  );
});

test("a reader is supported only when it answers exactly the supported protocol version", async () => {
  const seen: RequestInit[] = [];
  const answering = (status: number, body: string) =>
    (async (_url, init) => {
      seen.push(init!);
      return new Response(body, { status });
    }) as typeof fetch;
  const supports = (fetcher: typeof fetch) =>
    new HttpScopedClientReader(
      "http://everything:8080/internal/app-clients",
      fetcher,
    ).supports();
  assert.equal(await supports(answering(200, '{"scopedAppClients":1}')), true);
  assert.equal(seen[0]!.redirect, "error");
  assert.ok(seen[0]!.signal, "every request is bounded by a timeout");
  assert.equal(new Headers(seen[0]!.headers).get("authorization"), null);
  for (const [status, body] of [
    [200, '{"scopedAppClients":2}'],
    [200, '{"scopedAppClients":"1"}'],
    [200, '{"scopedAppClients":1,"extra":true}'],
    [200, "[1]"],
    [200, "null"],
    [200, "garbage"],
    [200, `{"scopedAppClients":1}${" ".repeat(2048)}`],
    [404, '{"scopedAppClients":1}'],
    [500, ""],
  ] as const)
    assert.equal(
      await supports(answering(status, body)),
      false,
      `${status} ${body}`,
    );
  assert.equal(
    await supports(async () => {
      throw new TypeError("redirect mode is set to error");
    }),
    false,
  );
  // A reader that never answers is a no, within the timeout.
  const hanging = new HttpScopedClientReader(
    "http://everything:8080/internal/app-clients",
    (async (_url, init) =>
      new Promise((_resolve, reject) =>
        init!.signal!.addEventListener("abort", () =>
          reject(init!.signal!.reason as Error),
        ),
      )) as typeof fetch,
    50,
  );
  assert.equal(await hanging.supports(), false);
});

test("the resolution caller check accepts only tokens issued to the named client", () => {
  const check = onlyClient("everything-artifact-client");
  const verified = { subject: "service-account" };
  assert.deepEqual(
    check(verified, { azp: "everything-artifact-client" }),
    verified,
  );
  for (const azp of [
    undefined,
    "everything-web",
    "everything-artifact-client ",
    ["everything-artifact-client"],
  ])
    assert.throws(() => check(verified, { azp }), String(azp));
  assert.throws(() => onlyClient(" "));
});
