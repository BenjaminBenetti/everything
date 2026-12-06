import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuthenticatedTransport } from "../../http/adapter/authenticated-transport.js";
import { HttpRequestError } from "../../http/model/http-request-error.js";
import { HttpProviderConnections } from "../adapter/http-provider-connections.js";

/** Connections over a fake API answering each request with `respond`, recording what was sent. */
function recording(respond: (path: string) => Response) {
  const requests: {
    path: string;
    method: string | undefined;
    body: unknown;
  }[] = [];
  const connections = new HttpProviderConnections(
    createAuthenticatedTransport(async (input, options = {}) => {
      requests.push({
        path: String(input),
        method: options.method,
        body: options.body,
      });
      return respond(String(input));
    }),
  );
  return { requests, connections };
}

/** A failure the server describes only by its code. */
function failure(code: string, status = 400): Response {
  return Response.json(
    { code, message: "server text that is never shown" },
    { status },
  );
}

test("Grok sign-in starts and checks with bodiless POSTs to its own routes", async () => {
  const code = {
    userCode: "ABCD-1234",
    verificationUri: "https://accounts.x.ai/oauth2/device",
    expiresAt: "2026-12-06T12:30:00Z",
    intervalSeconds: 5,
  };
  const { requests, connections } = recording((path) =>
    path.endsWith("/authorize")
      ? Response.json(code)
      : Response.json({ status: "pending", intervalSeconds: 10 }),
  );
  assert.deepEqual(await connections.authorizeGrok(), code);
  assert.deepEqual(await connections.completeGrok(), {
    status: "pending",
    intervalSeconds: 10,
  });
  assert.deepEqual(requests, [
    { path: "/v1/providers/grok/authorize", method: "POST", body: undefined },
    { path: "/v1/providers/grok/complete", method: "POST", body: undefined },
  ]);
});

test("each way a Grok sign-in ends is explained from its code alone", async () => {
  for (const [code, message] of [
    ["PROVIDER_SIGN_IN_DECLINED", /declined/],
    ["PROVIDER_SIGN_IN_EXPIRED", /code expired/],
    ["PROVIDER_AUTHORIZATION_FAILED", /couldn’t be completed/],
  ] as const) {
    const { connections } = recording(() => failure(code));
    await assert.rejects(connections.completeGrok(), (error: Error) => {
      assert.ok(error instanceof HttpRequestError);
      assert.equal(error.code, code);
      assert.match(error.message, message);
      assert.ok(!error.message.includes("server text"));
      return true;
    });
  }
  await assert.rejects(
    recording(() =>
      failure("PROVIDER_AUTHORIZATION_FAILED"),
    ).connections.authorizeGrok(),
    /Grok sign-in couldn’t start/,
  );
  // Codes from elsewhere keep the transport's own explanation.
  await assert.rejects(
    recording(() => failure("RATE_LIMITED", 429)).connections.completeGrok(),
    /Too many requests/,
  );
});
