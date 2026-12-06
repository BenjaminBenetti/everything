import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProviderConnections } from "../interface/provider-connections.js";
import { providerController } from "../controller/provider-controller.js";
import { chatGptCallbackController } from "../controller/chatgpt-callback-controller.js";
import { authenticatedTestServer } from "../../http/test/test-server.js";

test("provider routes derive ownership from authentication and reject unsupported inputs", async (context) => {
  const app = authenticatedTestServer();
  context.after(() => app.close());
  const calls: unknown[] = [];
  const operations = {
    /** Record only schema-validated arguments and the authenticated subject. */
    async save(...args: unknown[]) {
      calls.push(args);
      return {
        provider: "anthropic",
        configured: true,
        status: "verified",
        baseUrl: null,
        model: null,
        account: null,
        verifiedAt: "now",
        lastCheckedAt: "now",
        message: null,
      };
    },
  } as unknown as ProviderConnections;
  await providerController(app, operations);
  const saved = await app.inject({
    method: "PUT",
    url: "/providers/anthropic",
    payload: { apiKey: "test-key" },
  });
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(calls, [["owner", "anthropic", { apiKey: "test-key" }]]);
  for (const [url, payload] of [
    ["/providers/chatgpt", { apiKey: "test-key" }],
    ["/providers/grok", { apiKey: "test-key" }],
    ["/providers/unknown", { apiKey: "test-key" }],
    ["/providers/anthropic", { ownerId: "someone-else", apiKey: "test-key" }],
    ["/providers/anthropic", { apiKey: "x".repeat(8193) }],
  ] as const) {
    assert.equal(
      (await app.inject({ method: "PUT", url, payload })).statusCode,
      400,
    );
  }
  assert.equal(calls.length, 1);
});

test("Grok sign-in routes act for the authenticated owner and return only the code and connection", async (context) => {
  const app = authenticatedTestServer();
  context.after(() => app.close());
  const calls: unknown[] = [];
  const connection = {
    provider: "grok",
    configured: true,
    status: "verified",
    baseUrl: null,
    model: "grok-plan-model",
    account: "person@example.test",
    verifiedAt: "now",
    lastCheckedAt: "now",
    message: null,
  };
  let approved = false;
  const operations = {
    /** Return a code alongside a field that must never reach the browser. */
    async authorizeGrok(owner: string) {
      calls.push(["authorize", owner]);
      return {
        userCode: "ABCD-1234",
        verificationUri: "https://accounts.x.ai/oauth2/device",
        expiresAt: "later",
        intervalSeconds: 5,
        deviceCode: "private-device-code",
      };
    },
    /** Wait once, then complete. */
    async completeGrok(owner: string) {
      calls.push(["complete", owner]);
      return approved
        ? { status: "complete", connection }
        : { status: "pending", intervalSeconds: 10 };
    },
  } as unknown as ProviderConnections;
  await providerController(app, operations);
  const started = await app.inject({
    method: "POST",
    url: "/providers/grok/authorize",
  });
  assert.equal(started.statusCode, 200);
  assert.deepEqual(started.json(), {
    userCode: "ABCD-1234",
    verificationUri: "https://accounts.x.ai/oauth2/device",
    expiresAt: "later",
    intervalSeconds: 5,
  });
  const waiting = await app.inject({
    method: "POST",
    url: "/providers/grok/complete",
  });
  assert.deepEqual(waiting.json(), { status: "pending", intervalSeconds: 10 });
  approved = true;
  const done = await app.inject({
    method: "POST",
    url: "/providers/grok/complete",
  });
  assert.deepEqual(done.json(), { status: "complete", connection });
  assert.deepEqual(calls, [
    ["authorize", "owner"],
    ["complete", "owner"],
    ["complete", "owner"],
  ]);
});

test("loopback callback returns to the configured hostname without exchanging tokens or leaking code into the request path", async (context) => {
  const app = authenticatedTestServer();
  context.after(() => app.close());
  const redirect = "http://127.0.0.1:8080/v1/providers/chatgpt/callback";
  await chatGptCallbackController(
    app,
    "https://everything.example.test",
    redirect,
  );
  const response = await app.inject(
    "/v1/providers/chatgpt/callback?code=temporary&state=attempt&client_id=issued",
  );
  assert.equal(response.statusCode, 302);
  const location = new URL(response.headers.location!);
  assert.equal(location.origin, "https://everything.example.test");
  assert.equal(location.search, "");
  assert.equal(
    new URLSearchParams(location.hash.slice(1)).get("chatgpt"),
    redirect + "?code=temporary&state=attempt&client_id=issued",
  );
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["referrer-policy"], "no-referrer");
});
