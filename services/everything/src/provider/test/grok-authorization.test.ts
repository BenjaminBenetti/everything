import assert from "node:assert/strict";
import { test } from "node:test";
import type { OidcIdentityVerifier } from "@everything/security/oidc";
import { XaiGrokAuthorization } from "../adapter/grok-authorization.js";
import type { PendingDeviceAuthorization } from "../model/stored-provider.js";

const clientId = "b1a00492-073a-47ea-816f-4c329264a828";

/** A JSON response with the given status. */
function json(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}

/** xAI's authorization server answering each form request in turn, recording what was sent. */
function authServer(...answers: (Response | Error)[]) {
  const requests: { url: string; fields: Record<string, string> }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    requests.push({
      url: String(input),
      fields: Object.fromEntries(init?.body as URLSearchParams),
    });
    const answer = answers.shift();
    assert.ok(answer, "unexpected request");
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { requests, fetcher };
}

/** Accept only an ID token named `valid` for xAI's client, as xAI's keys would. */
const identity: OidcIdentityVerifier = {
  async verify(token, audience) {
    assert.equal(audience, clientId);
    if (token !== "valid") throw new Error("bad signature");
    return { subject: "person", email: "person@example.test" };
  },
};

/** A pending attempt that may poll now. */
function due(
  changes: Partial<PendingDeviceAuthorization> = {},
): PendingDeviceAuthorization {
  return {
    deviceCode: "device-code",
    intervalSeconds: 5,
    expiresAt: Date.now() + 60_000,
    nextPollAt: Date.now() - 1,
    ...changes,
  };
}

test("a Grok sign-in asks xAI for a code with the public client and plan scopes, keeping the device code private", async () => {
  const server = authServer(
    json({
      device_code: "device-code",
      user_code: "ABCD-1234",
      verification_uri: "https://accounts.x.ai/oauth2/device",
      verification_uri_complete:
        "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234",
      expires_in: 1800,
      interval: 5,
    }),
  );
  const started = Date.now();
  const { pending, authorization } = await new XaiGrokAuthorization(
    identity,
    server.fetcher,
  ).begin();
  assert.deepEqual(server.requests, [
    {
      url: "https://auth.x.ai/oauth2/device/code",
      fields: {
        client_id: clientId,
        scope: "openid profile email offline_access grok-cli:access api:access",
        referrer: "everything",
      },
    },
  ]);
  assert.equal(pending.deviceCode, "device-code");
  assert.equal(pending.intervalSeconds, 5);
  assert.ok(pending.expiresAt >= started + 1_800_000);
  assert.ok(pending.nextPollAt >= started + 5000);
  assert.deepEqual(authorization, {
    userCode: "ABCD-1234",
    verificationUri: "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234",
    expiresAt: new Date(pending.expiresAt).toISOString(),
    intervalSeconds: 5,
  });
  assert.ok(!JSON.stringify(authorization).includes("device-code"));
});

test("a Grok code is refused unless xAI sends an HTTPS approval page, and a missing interval means five seconds", async () => {
  const fields = {
    device_code: "device-code",
    user_code: "ABCD-1234",
    expires_in: 600,
  };
  for (const verification_uri of [
    "http://accounts.x.ai/oauth2/device",
    "javascript:alert(1)",
    "https://user:secret@accounts.x.ai/",
    undefined,
  ])
    await assert.rejects(
      new XaiGrokAuthorization(
        identity,
        authServer(json({ ...fields, verification_uri })).fetcher,
      ).begin(),
      { code: "PROVIDER_AUTHORIZATION_FAILED" },
    );
  const { authorization } = await new XaiGrokAuthorization(
    identity,
    authServer(
      json({
        ...fields,
        verification_uri: "https://accounts.x.ai/oauth2/device",
        verification_uri_complete: "http://accounts.x.ai/insecure",
        interval: 0,
      }),
    ).fetcher,
  ).begin();
  assert.equal(
    authorization.verificationUri,
    "https://accounts.x.ai/oauth2/device",
  );
  assert.equal(authorization.intervalSeconds, 5);
  await assert.rejects(
    new XaiGrokAuthorization(
      identity,
      authServer(new Error("offline")).fetcher,
    ).begin(),
    /could not reach xAI/,
  );
  await assert.rejects(
    new XaiGrokAuthorization(
      identity,
      authServer(json({ error: "invalid_client" }, 401)).fetcher,
    ).begin(),
    /could not start a sign-in/,
  );
});

test("polling waits for the interval, keeps waiting through pending and transient answers, and slows down when asked", async () => {
  const early = due({ nextPollAt: Date.now() + 60_000 });
  const quiet = authServer();
  const adapter = new XaiGrokAuthorization(identity, quiet.fetcher);
  assert.deepEqual(await adapter.poll(early), {
    status: "pending",
    pending: early,
  });
  assert.equal(quiet.requests.length, 0);
  const server = authServer(
    json({ error: "authorization_pending" }, 400),
    json({ error: "slow_down" }, 400),
    json({ error: "slow_down", interval: 30 }, 400),
    new Error("offline"),
    json({ error: "temporarily_unavailable" }, 503),
  );
  const polling = new XaiGrokAuthorization(identity, server.fetcher);
  const intervals = [];
  for (let poll = 0; poll < 5; poll++) {
    const before = Date.now();
    const result = await polling.poll(due());
    assert.equal(result.status, "pending");
    if (result.status !== "pending") return;
    assert.ok(
      result.pending.nextPollAt >=
        before + result.pending.intervalSeconds * 1000,
    );
    intervals.push(result.pending.intervalSeconds);
  }
  assert.deepEqual(intervals, [5, 10, 30, 5, 5]);
  assert.deepEqual(server.requests[0], {
    url: "https://auth.x.ai/oauth2/token",
    fields: {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: clientId,
      device_code: "device-code",
    },
  });
});

test("a declined, expired, or refused code ends the attempt with a plain reason", async () => {
  for (const [answer, code] of [
    [json({ error: "access_denied" }, 400), "PROVIDER_SIGN_IN_DECLINED"],
    [json({ error: "authorization_denied" }, 400), "PROVIDER_SIGN_IN_DECLINED"],
    [json({ error: "expired_token" }, 400), "PROVIDER_SIGN_IN_EXPIRED"],
    [json({ error: "invalid_grant" }, 400), "PROVIDER_AUTHORIZATION_FAILED"],
  ] as const)
    await assert.rejects(
      new XaiGrokAuthorization(identity, authServer(answer).fetcher).poll(
        due(),
      ),
      { code },
    );
  const quiet = authServer();
  await assert.rejects(
    new XaiGrokAuthorization(identity, quiet.fetcher).poll(
      due({ expiresAt: Date.now() - 1 }),
    ),
    { code: "PROVIDER_SIGN_IN_EXPIRED" },
  );
  assert.equal(quiet.requests.length, 0);
});

test("an approved code yields expiring tokens and the account its verified ID token names", async () => {
  const tokens = {
    access_token: "access",
    refresh_token: "refresh",
    token_type: "Bearer",
    expires_in: 3600,
  };
  const started = Date.now();
  const approved = await new XaiGrokAuthorization(
    identity,
    authServer(json({ ...tokens, id_token: "valid" })).fetcher,
  ).poll(due());
  assert.equal(approved.status, "complete");
  if (approved.status !== "complete") return;
  assert.equal(approved.account, "person@example.test");
  assert.equal(approved.credential.accessToken, "access");
  assert.equal(approved.credential.refreshToken, "refresh");
  assert.ok(approved.credential.expiresAt! >= started + 3_600_000);
  const unnamed = await new XaiGrokAuthorization(
    identity,
    authServer(json(tokens)).fetcher,
  ).poll(due());
  assert.equal(unnamed.status === "complete" && unnamed.account, "xAI account");
  for (const body of [
    { ...tokens, id_token: "forged" },
    { ...tokens, refresh_token: undefined },
    { ...tokens, access_token: "" },
    { ...tokens, token_type: "mac" },
    { ...tokens, expires_in: -1 },
  ])
    await assert.rejects(
      new XaiGrokAuthorization(identity, authServer(json(body)).fetcher).poll(
        due(),
      ),
      { code: "PROVIDER_AUTHORIZATION_FAILED" },
    );
});

test("refresh renews only near expiry, keeps an unrotated refresh token, and asks for a new sign-in when xAI refuses", async () => {
  const fresh = {
    accessToken: "access",
    refreshToken: "refresh",
    expiresAt: Date.now() + 60 * 60_000,
  };
  const quiet = authServer();
  assert.equal(
    await new XaiGrokAuthorization(identity, quiet.fetcher).refresh(fresh),
    fresh,
  );
  assert.equal(quiet.requests.length, 0);
  const expiring = { ...fresh, expiresAt: Date.now() + 60_000 };
  const server = authServer(json({ access_token: "renewed", expires_in: 900 }));
  const renewed = await new XaiGrokAuthorization(
    identity,
    server.fetcher,
  ).refresh(expiring);
  assert.deepEqual(server.requests, [
    {
      url: "https://auth.x.ai/oauth2/token",
      fields: {
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: "refresh",
      },
    },
  ]);
  assert.equal(renewed.accessToken, "renewed");
  assert.equal(renewed.refreshToken, "refresh");
  assert.ok(renewed.expiresAt! > Date.now() + 800_000);
  await assert.rejects(
    new XaiGrokAuthorization(
      identity,
      authServer(json({ error: "invalid_grant" }, 400)).fetcher,
    ).refresh(expiring),
    /Grok sign-in has ended/,
  );
  await assert.rejects(
    new XaiGrokAuthorization(
      identity,
      authServer(json({}, 502)).fetcher,
    ).refresh(expiring),
    (error: Error & { code?: string }) => error.code === undefined,
  );
  await assert.rejects(
    new XaiGrokAuthorization(identity, quiet.fetcher).refresh({}),
    /Sign in to Grok again/,
  );
});

test("revocation signs out the refresh token and reports whether xAI confirmed it", async () => {
  const server = authServer(new Response(null, { status: 200 }));
  assert.equal(
    await new XaiGrokAuthorization(identity, server.fetcher).revoke({
      refreshToken: "refresh",
    }),
    true,
  );
  assert.deepEqual(server.requests, [
    {
      url: "https://auth.x.ai/oauth2/revoke",
      fields: {
        token: "refresh",
        token_type_hint: "refresh_token",
        client_id: clientId,
      },
    },
  ]);
  assert.equal(
    await new XaiGrokAuthorization(
      identity,
      authServer(new Error("offline")).fetcher,
    ).revoke({ refreshToken: "refresh" }),
    false,
  );
  assert.equal(
    await new XaiGrokAuthorization(
      identity,
      authServer(json({}, 500)).fetcher,
    ).revoke({ refreshToken: "refresh" }),
    false,
  );
  assert.equal(
    await new XaiGrokAuthorization(identity, authServer().fetcher).revoke({}),
    true,
  );
});
