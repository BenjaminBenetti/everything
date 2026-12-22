import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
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
  publicOrigin,
  serviceToken,
  sessionCookie,
} from "./app-http-fixture.js";

const teammate = "6f1c1f6e-8c7e-4c4b-9a43-2d8b8f7c8f11";
const last = "770d7b5a-1e48-493e-b508-b625eb33216a";
const permission = `/v1/artifacts/${appId}/thread-reset`;
const endpoint = `/v1/agents/${teammate}/messages/reset`;
const internal = `/internal/v1/owners/owner/artifacts/${appId}/thread-reset`;
const scoped = accessToken("bound-account", everythingAppClientId(appId), {
  aud: everythingAppAudience,
});
const decision = { release: 2, allowed: true };
const confirmed = { lastMessageId: last };

/** Simulate a backend that sends no ambient browser credentials. */
function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}

/** Keep a small authoritative app and main thread behind the real HTTP handlers and verifier. */
async function application(context: TestContext) {
  const state = {
    allowed: false,
    bound: true,
    busy: false,
    last: last as string | null,
    changes: 0,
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
      if (path === internal) {
        assert.equal(init.method, "PUT");
        assert.equal(headers.get("x-everything-actor-id"), "owner");
        assert.equal(headers.get("x-everything-actor-name"), "You");
        if (body.release !== decision.release)
          return Response.json({}, { status: 409 });
        assert.deepEqual(body, { release: 2, allowed: Boolean(body.allowed) });
        state.allowed = body.allowed;
        state.changes++;
        return new Response(null, { status: 204 });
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
        Response.json({ allowed: current && state.allowed })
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
    change: (
      headers: Record<string, string>,
      payload: object = decision,
      url = permission,
    ) => app.inject({ method: "PUT", url, headers, payload }),
    reset: (
      headers: Record<string, string>,
      payload: object = confirmed,
      url = endpoint,
    ) => app.inject({ method: "POST", url, headers, payload }),
  };
}

// ===========================================
// Owner consent
// ===========================================

test("a decision requires this app's signed-in browser owner, exact origin and reviewed release", async (context) => {
  const { change, state } = await application(context);
  const { origin: _origin, ...noOrigin } = browser;
  for (const headers of [
    noOrigin,
    { ...browser, origin: "null" },
    { ...browser, origin: "https://public-apps.everything.test" },
    { ...browser, "sec-fetch-site": "same-site" },
  ]) {
    const response = await change(headers);
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().code, "SESSION_ORIGIN_REJECTED");
  }
  for (const token of [appToken, scoped, serviceToken, ownerToken]) {
    const response = await change({ ...browser, ...bearer(token) });
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().code, "SIGNED_IN_USER_REQUIRED");
  }
  assert.equal((await change({ origin: publicOrigin })).statusCode, 401);
  assert.equal(
    (await change({ ...browser, ...bearer("invalid") })).statusCode,
    401,
  );
  assert.equal(
    (await change({ ...browser, cookie: `${sessionCookie}=other-session` }))
      .statusCode,
    404,
  );
  for (const payload of [
    { allowed: true },
    { release: 2 },
    { ...decision, release: 0 },
    { ...decision, allowed: "true" },
    { ...decision, ownerId: "owner" },
  ])
    assert.equal((await change(browser, payload)).statusCode, 400);
  assert.equal(
    (await change(browser, decision, permission.replace(appId, "planner")))
      .statusCode,
    400,
  );
  const stale = await change(browser, { ...decision, release: 1 });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().code, "THREAD_RESET_REQUEST_CHANGED");
  assert.equal(state.changes, 0);
  const success = await change({
    ...browser,
    "x-everything-actor-id": "teammate",
    "x-everything-actor-name": "Forged",
  });
  assert.equal(success.statusCode, 204);
  assert.equal(success.headers["cache-control"], "no-store");
  assert.equal(success.body, "");
  assert.equal(state.changes, 1);
  assert.equal(state.lookups, 0);
});

// ===========================================
// Main thread only
// ===========================================

for (const [kind, token] of [
  ["mapped", appToken],
  ["scoped", scoped],
] as const) {
  test(`the same ${kind} token needs current approval for every reset and keeps all other restrictions`, async (context) => {
    const { change, reset, state, app } = await application(context);
    const headers = bearer(token);
    const denied = await reset(headers);
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.json().code, "APP_THREAD_RESET_FORBIDDEN");
    assert.match(denied.json().message, /teammate-thread-reset.+Apps/);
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
    assert.equal((await change(browser)).statusCode, 204);
    for (const payload of [
      {},
      { lastMessageId: "old" },
      { ...confirmed, appId },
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

    // The service account stays server-side and approval unlocks no other browser operation.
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
    assert.equal(
      (await change(headers, { ...decision, allowed: false })).statusCode,
      403,
    );
    assert.equal(state.changes, 1);
    assert.equal(
      (await change(browser, { ...decision, allowed: false })).statusCode,
      204,
    );
    const before = state.checks;
    state.last = last;
    assert.equal((await reset(headers)).body, denied.body);
    assert.equal(state.checks, before + 1);
    assert.equal(state.resets, 2);
    assert.equal(state.last, last);
  });
}

test("only the original same-origin session path can reset without verified app authority", async (context) => {
  const { reset, state } = await application(context);
  const { origin: _origin, ...noOrigin } = browser;
  for (const headers of [
    noOrigin,
    { ...browser, origin: "https://app.test" },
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
  const { change, reset, state } = await application(context);
  const forged = {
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
  assert.equal((await change(browser)).statusCode, 204);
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
