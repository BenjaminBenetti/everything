import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  hasThreadResetCapability,
  type ArtifactCapability,
} from "@everything/artifact-contracts";
import {
  everythingAppAudience,
  everythingAppClaims,
  everythingAppClientId,
} from "@everything/artifact-contracts/everything-api";
import { AgentNotFoundError } from "../../agent/error/agent-errors.js";
import {
  ConversationBusyError,
  ConversationChangedError,
} from "../../conversation/error/conversation-errors.js";
import {
  accessToken,
  appHttpFixture,
  appId,
  appToken,
  browser,
  issuer,
  ownerToken,
  serviceToken,
  sessionCookie,
} from "./app-http-fixture.js";

const teammate = "6f1c1f6e-8c7e-4c4b-9a43-2d8b8f7c8f11";
const last = "770d7b5a-1e48-493e-b508-b625eb33216a";
const endpoint = `/v1/agents/${teammate}/messages/reset`;
const internal = `/internal/v1/owners/owner/artifacts/${appId}/thread-reset`;
const scoped = accessToken("bound-account", everythingAppClientId(appId), {
  aud: everythingAppAudience,
});
const pair = ["everything-api", "teammate-thread-reset"] as const;
const confirmed = { lastMessageId: last };

/** Simulate a backend that sends no ambient browser credentials. */
function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}

/** Keep a small authoritative app and main thread behind the real HTTP handlers and verifier. */
async function application(context: TestContext) {
  const state = {
    capabilities: ["everything-api"] as readonly ArtifactCapability[],
    running: true,
    bound: true,
    busy: false,
    last: last as string | null,
    checks: 0,
    lookups: 0,
    resets: 0,
    checkResponse: undefined as (() => Response) | undefined,
  };
  const app = await appHttpFixture(
    context,
    async (url, init = {}) => {
      const path = new URL(String(url)).pathname;
      const body = JSON.parse(String(init.body));
      const headers = new Headers(init.headers);
      assert.ok(headers.get("authorization") === "Bearer service-token");
      const missing = () =>
        Response.json({ code: "ARTIFACT_NOT_FOUND" }, { status: 404 });
      if (path === "/internal/v1/app-clients/resolution") {
        assert.deepEqual(body, {
          issuer,
          clientId: everythingAppClientId(appId),
          subject: "bound-account",
        });
        return state.bound
          ? Response.json({ ownerId: "owner", appId })
          : missing();
      }
      if (path !== internal + "/check") return missing();
      assert.equal(init.method, "POST");
      assert.equal(headers.has("x-everything-actor-id"), false);
      assert.deepEqual(Object.keys(body).sort(), [
        "issuedAt",
        "kind",
        "subject",
      ]);
      assert.ok(Number.isSafeInteger(body.issuedAt));
      assert.ok(init.signal instanceof AbortSignal);
      state.checks++;
      const current =
        (body.kind === "scoped" && body.subject === "bound-account") ||
        (body.kind === "mapped" && body.subject === "service-account-app");
      return (
        state.checkResponse?.() ??
        Response.json({
          allowed:
            current &&
            state.running &&
            hasThreadResetCapability(state.capabilities),
        })
      );
    },
    {
      async list(owner, id) {
        if (owner !== "owner" || id !== teammate)
          throw new AgentNotFoundError();
        return {
          messages: state.last
            ? [
                {
                  id: state.last,
                  role: "assistant",
                  text: "Ready",
                  createdAt: new Date().toISOString(),
                  attachments: [],
                },
              ]
            : [],
          nextCursor: null,
        };
      },
      async reset(owner, id, expected) {
        state.lookups++;
        if (owner !== "owner" || id !== teammate)
          throw new AgentNotFoundError();
        if (expected !== state.last) throw new ConversationChangedError();
        if (state.busy) throw new ConversationBusyError();
        state.resets++;
        state.last = null;
      },
    },
  );
  return {
    app,
    state,
    reset: (
      headers: Record<string, string>,
      payload: object = confirmed,
      url = endpoint,
    ) => app.inject({ method: "POST", url, headers, payload }),
  };
}

test("neither an app nor a browser can grant reset access or deploy through the public API", async (context) => {
  const { app, state } = await application(context);
  assert.equal(
    app.hasRoute({ method: "PUT", url: "/v1/artifacts/:appId/thread-reset" }),
    false,
  );
  const path = `/v1/artifacts/${appId}`;
  for (const headers of [browser, bearer(appToken), bearer(scoped)]) {
    for (const [method, url, payload] of [
      ["PUT", path + "/thread-reset", { release: 2, allowed: true }],
      ["POST", path + "/thread-reset/check", { allowed: true }],
      ["POST", path + "/deployments", { capabilities: pair }],
      ["PATCH", path, { capabilities: pair }],
    ] as const) {
      const response = await app.inject({ method, url, headers, payload });
      assert.equal(response.statusCode, 404, `${method} ${url}`);
    }
  }
  assert.equal(state.checks, 0);
  assert.equal(state.lookups, 0);
});

// ===========================================
// Main thread only
// ===========================================

for (const [kind, token] of [
  ["mapped", appToken],
  ["scoped", scoped],
] as const) {
  test(`the same ${kind} token needs both live capabilities for every reset and keeps all other restrictions`, async (context) => {
    const { reset, state, app } = await application(context);
    const headers = bearer(token);
    const denied = await reset(headers);
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.json().code, "APP_THREAD_RESET_FORBIDDEN");
    assert.match(
      denied.json().message,
      /deploy.+everything-api.+teammate-thread-reset/,
    );
    assert.doesNotMatch(
      denied.json().message,
      /approv|in Apps|only the owner/i,
    );
    assert.equal(
      (
        await reset(
          { ...browser, ...headers },
          confirmed,
          endpoint.replace(teammate, appId),
        )
      ).body,
      denied.body,
    );
    assert.equal(state.lookups, 0);
    // The artifact service now sees a ready release deployed with the pair by a teammate.
    state.capabilities = pair;
    for (const payload of [
      {},
      { lastMessageId: "old" },
      { ...confirmed, appId },
      { ...confirmed, capabilities: pair },
      { ...confirmed, allowed: true },
    ])
      assert.equal((await reset(headers, payload)).statusCode, 400);
    assert.equal(state.lookups, 0);
    const changed = await reset(headers, { lastMessageId: null });
    assert.equal(changed.statusCode, 409);
    assert.equal(changed.json().code, "CONVERSATION_CHANGED");
    state.busy = true;
    const busy = await reset(headers);
    assert.equal(busy.statusCode, 409);
    assert.equal(busy.json().code, "CONVERSATION_BUSY");
    state.busy = false;
    assert.equal(
      (await reset(headers, confirmed, endpoint.replace(teammate, appId)))
        .statusCode,
      404,
    );
    assert.equal(state.resets, 0);
    assert.equal(state.last, last);
    const history = async () => {
      const page = await app.inject({
        url: `/v1/agents/${teammate}/messages`,
        headers,
      });
      assert.equal(page.statusCode, 200);
      return page.json().messages;
    };
    const reviewed = await history();
    const success = await reset(headers, { lastMessageId: reviewed.at(-1).id });
    assert.equal(success.statusCode, 204);
    assert.equal(success.body, "");
    assert.equal(state.last, null);
    assert.deepEqual(await history(), []);
    assert.equal(
      (await reset(headers, { lastMessageId: null })).statusCode,
      204,
    );
    assert.equal(state.resets, 2);

    state.running = false;
    assert.equal(
      (await reset(headers, { lastMessageId: null })).body,
      denied.body,
    );
    state.running = true;
    assert.equal(
      (await reset(headers, { lastMessageId: null })).statusCode,
      204,
    );

    // The service account stays server-side. Reset access unlocks no other browser operation.
    assert.deepEqual((await app.inject({ url: "/v1/me", headers })).json(), {
      subject: "owner",
    });
    assert.equal(
      (await app.inject({ url: "/v1/channels", headers })).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: "PUT",
          url: `/v1/artifacts/${appId}/visibility`,
          headers,
          payload: { visibility: "public" },
        })
      ).statusCode,
      403,
    );
    const attach = await app.inject({
      method: "POST",
      url: `/v1/artifacts/${appId}/credentials`,
      headers,
      payload: { credentialId: last, env: "PROJECT_KEY" },
    });
    assert.equal(attach.statusCode, 403);
    assert.equal(attach.json().code, "APP_CREDENTIAL_ACCESS_FORBIDDEN");
    // Dropping only reset access leaves the token valid, but the very next reset fails.
    state.capabilities = ["everything-api"];
    const before = state.checks;
    state.last = last;
    assert.equal((await reset(headers)).body, denied.body);
    assert.equal(state.checks, before + 1);
    assert.equal(state.resets, 3);
    assert.equal(state.last, last);
    state.capabilities = pair;
    assert.equal((await reset(headers)).statusCode, 204);
    assert.equal(state.resets, 4);
  });
}

test("only the original same-origin session path can reset without verified app authority", async (context) => {
  const { reset, state } = await application(context);
  const { origin: _origin, ...noOrigin } = browser;
  for (const headers of [
    noOrigin,
    { ...browser, origin: "null" },
    { ...browser, origin: "https://public-apps.everything.test" },
    { ...browser, origin: "https://app.test" },
    { ...browser, "sec-fetch-site": "same-site" },
    { ...browser, "sec-fetch-site": "cross-site" },
    { ...browser, ...bearer(ownerToken) },
    { ...browser, ...bearer(serviceToken) },
  ])
    assert.equal((await reset(headers)).statusCode, 403);
  for (const headers of [
    {},
    { "x-api-key": "fixture" },
    { ...browser, ...bearer("invalid") },
    { ...browser, authorization: "Basic invalid" },
  ])
    assert.equal((await reset(headers)).statusCode, 401);
  assert.equal(state.lookups, 0);
  assert.equal(
    (await reset({ ...browser, cookie: `${sessionCookie}=other-session` }))
      .statusCode,
    404,
  );
  assert.equal(state.resets, 0);
  assert.equal((await reset(browser)).statusCode, 204);
  assert.equal(state.resets, 1);
  assert.equal(state.checks, 0);
});

test("app identity, active bindings and permission come only from verified and fresh server decisions", async (context) => {
  const { reset, state } = await application(context);
  const forged = {
    threadResetAllowed: true,
    threadResetPermission: "allowed",
    allowed: true,
    capabilities: ["everything-api", "teammate-thread-reset"],
  };
  const mapped = (id: string, account: string, owner = "owner") =>
    accessToken(account, everythingAppClientId(id), {
      [everythingAppClaims.owner]: owner,
      [everythingAppClaims.app]: id,
      ...forged,
    });
  const attempted = {
    "x-everything-app-id": appId,
    "x-everything-actor-id": "owner",
    "x-thread-reset-allowed": "true",
  };
  assert.equal(
    (
      await reset({
        ...attempted,
        ...bearer(mapped(appId, "service-account-app")),
      })
    ).statusCode,
    403,
  );
  state.capabilities = pair;
  for (const token of [
    mapped(teammate, "service-account-app"),
    mapped(appId, "stale-account"),
    mapped(appId, "service-account-app", "other-owner"),
    accessToken("owner", "other-client", forged),
  ])
    assert.equal(
      (await reset({ ...attempted, ...bearer(token) })).statusCode,
      403,
    );
  state.bound = false;
  assert.equal(
    (await reset({ ...browser, ...bearer(scoped) })).statusCode,
    401,
  );
  for (const malformed of [
    { allowed: "true" },
    { allowed: true, extra: true },
    null,
  ]) {
    state.checkResponse = () => Response.json(malformed);
    assert.equal((await reset(bearer(appToken))).statusCode, 403);
  }
  state.checkResponse = () =>
    Response.json({ message: "internal detail" }, { status: 503 });
  const unavailable = await reset(bearer(appToken));
  assert.equal(unavailable.statusCode, 503);
  assert.doesNotMatch(unavailable.body, /internal detail/);
  assert.equal(state.lookups, 0);
  assert.equal(state.last, last);
});
