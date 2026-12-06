import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionCipher } from "@everything/security/session-cipher";
import type { ProviderStore } from "../interface/provider-repository.js";
import type { ChatGptAuthorization } from "../interface/chatgpt-authorization.js";
import type { GrokAuthorization } from "../interface/grok-authorization.js";
import type {
  StoredProvider,
  ProviderCredential,
} from "../model/stored-provider.js";
import type { VerificationInput } from "../interface/connection-verifier.js";
import { ProviderConnectionService } from "../service/provider-connections.js";
import {
  providerLimits,
  type ProviderConnection,
} from "@everything/provider-contracts";
import { ProviderAuthorizationError } from "../error/provider-errors.js";

/** The Anthropic connection in a listing, wherever the catalog orders it. */
function anthropic(connections: readonly ProviderConnection[]) {
  return connections.find((connection) => connection.provider === "anthropic");
}

/** Keep persistence outside a service instance so restart tests exercise restoration. */
function fixture() {
  const records = new Map<string, StoredProvider>();
  const cipher = new SessionCipher(Buffer.alloc(32, 3).toString("base64"));
  const store: ProviderStore = {
    /** Apply ownership to the fake database query. */
    async list({ ownerId }) {
      return [...records.values()].filter(
        (record) => record.ownerId === ownerId,
      );
    },
    /** Retain an independent copy of encrypted database records. */
    async save({ ownerId }, record) {
      assert.equal(ownerId, record.ownerId);
      records.set(record.id, structuredClone(record));
    },
    /** Missing and inaccessible identifiers behave identically. */
    async delete({ ownerId }, id) {
      if (records.get(id)?.ownerId === ownerId) records.delete(id);
    },
  };
  let failure = false;
  const inputs: VerificationInput[] = [];
  const verifier = {
    /** Simulate completed inference or an upstream error containing sensitive text. */
    async verify(input: VerificationInput) {
      inputs.push(input);
      if (failure) throw new Error("secret-test-key upstream body");
      return "test-model";
    },
  };
  const authorization: ChatGptAuthorization = {
    /** Prepare an owner-bound attempt without contacting a user account. */
    begin(credential) {
      return {
        credential: { ...credential, hostId: credential.hostId ?? "test-host" },
        pending: {
          state: "state",
          nonce: "nonce",
          verifier: "verifier",
          redirectUri: "http://127.0.0.1:8080/callback",
          clientId: "issued",
          expiresAt: Date.now() + 10000,
        },
        authorization: {
          url: "https://auth.openai.com/authorize?state=state",
          redirectUri: "http://127.0.0.1:8080/callback",
          expiresAt: new Date(Date.now() + 10000).toISOString(),
        },
      };
    },
    /** Yield tokens only after the registration has been persisted. */
    async complete(credential, _pending, _callback, retain) {
      await retain({ ...credential, clientId: "issued" });
      return {
        credential: {
          ...credential,
          accessToken: "access",
          refreshToken: "old-refresh",
          clientId: "issued",
        },
        account: "Test account",
      };
    },
    /** Rotate on each check to prove failures cannot discard a replacement token. */
    async refresh(credential) {
      return { ...credential, refreshToken: "new-refresh" };
    },
    /** Confirm remote revocation in the test protocol. */
    async revoke() {
      return true;
    },
  };
  /** What the next Grok poll finds, and how its sign-out goes. */
  const grok = {
    answer: "pending" as "pending" | "approved" | "declined",
    revoked: [] as ProviderCredential[],
    revokes: true,
  };
  const grokAuthorization: GrokAuthorization = {
    /** Issue a code without contacting xAI. */
    async begin() {
      return {
        pending: {
          deviceCode: "private-device-code",
          intervalSeconds: 5,
          expiresAt: Date.now() + 60_000,
          nextPollAt: Date.now(),
        },
        authorization: {
          userCode: "ABCD-1234",
          verificationUri:
            "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          intervalSeconds: 5,
        },
      };
    },
    /** Answer as the test decides, slowing down while the code is unapproved. */
    async poll(pending) {
      if (grok.answer === "declined")
        throw new ProviderAuthorizationError("Grok sign-in was declined.");
      if (grok.answer === "pending")
        return {
          status: "pending",
          pending: { ...pending, intervalSeconds: pending.intervalSeconds + 5 },
        };
      return {
        status: "complete",
        credential: {
          accessToken: "grok-access",
          refreshToken: "grok-refresh",
          expiresAt: Date.now() + 3_600_000,
        },
        account: "grok@example.test",
      };
    },
    /** Renew on each use, like the ChatGPT fixture. */
    async refresh(credential) {
      return { ...credential, accessToken: "grok-renewed" };
    },
    /** Record the sign-out and report whether xAI confirmed it. */
    async revoke(credential) {
      grok.revoked.push(credential);
      return grok.revokes;
    },
  };
  /** Reconstruct the service against the same durable store. */
  function service() {
    return new ProviderConnectionService(
      store,
      cipher,
      {
        chatgpt: verifier,
        grok: verifier,
        anthropic: verifier,
        xai: verifier,
        "openai-compatible": verifier,
      },
      { chatgpt: authorization, grok: grokAuthorization },
    );
  }
  return {
    records,
    cipher,
    inputs,
    verifier,
    service,
    grok,
    fail: () => {
      failure = true;
    },
  };
}

test("encrypts credentials, restores after service restart, and isolates owners", async () => {
  const state = fixture();
  const saved = await state
    .service()
    .save("owner", "anthropic", { apiKey: "secret-test-key" });
  assert.equal(saved.status, "verified");
  assert.equal(
    saved.lastCheckedAt,
    [...state.records.values()][0]!.lastCheckedAt?.toISOString(),
  );
  assert.ok(!JSON.stringify(saved).includes("secret-test-key"));
  const record = [...state.records.values()][0]!;
  assert.ok(!record.encryptedCredential.includes("secret-test-key"));
  assert.ok(
    (await state.cipher.open(record.encryptedCredential)).includes(
      "secret-test-key",
    ),
  );
  assert.equal(
    anthropic(await state.service().list("owner"))?.status,
    "verified",
  );
  assert.ok(
    (await state.service().list("outsider")).every(
      (provider) => !provider.configured,
    ),
  );
  await assert.rejects(state.service().verify("outsider", "anthropic"), {
    code: "PROVIDER_NOT_CONNECTED",
  });
  await state.service().disconnect("outsider", "anthropic");
  assert.equal(state.records.size, 1);
  await state.service().disconnect("owner", "anthropic");
  assert.equal(state.records.size, 0);
  await assert.rejects(state.service().access("owner", "anthropic"), {
    code: "PROVIDER_INACTIVE",
  });
});

test("elapsed time preserves connection status, while failed checks revoke access without exposing provider bodies", async () => {
  const state = fixture();
  await state
    .service()
    .save("owner", "anthropic", { apiKey: "secret-test-key" });
  const record = [...state.records.values()][0]!;
  state.records.set(record.id, {
    ...record,
    verifiedAt: new Date(
      Date.now() - providerLimits.verificationIntervalMs - 1000,
    ),
  });
  assert.equal(
    anthropic(await state.service().list("owner"))?.status,
    "verified",
  );
  assert.equal(
    (await state.service().access("owner", "anthropic")).credential.apiKey,
    "secret-test-key",
  );
  await assert.rejects(state.service().access("outsider", "anthropic"), {
    code: "PROVIDER_INACTIVE",
  });
  state.fail();
  const failed = await state.service().verify("owner", "anthropic");
  assert.equal(failed.status, "error");
  assert.equal(failed.verifiedAt, null);
  assert.ok(failed.lastCheckedAt);
  assert.ok(!JSON.stringify(failed).includes("secret-test-key"));
  assert.equal(anthropic(await state.service().list("owner"))?.status, "error");
  await assert.rejects(state.service().access("owner", "anthropic"), {
    code: "PROVIDER_INACTIVE",
  });
});

test("automatic checks respect the persisted 24-hour boundary across concurrent calls and restarts", async (context) => {
  const start = new Date("2026-01-01T00:00:00Z").getTime();
  context.mock.timers.enable({ apis: ["Date"], now: start });
  const state = fixture();
  const service = state.service();
  const saved = await service.save("owner", "openai-compatible", {
    baseUrl: "http://model.local/v1",
    apiKey: "secret-test-key",
  });
  assert.equal(providerLimits.verificationIntervalMs, 24 * 60 * 60 * 1000);
  context.mock.timers.setTime(
    start + providerLimits.verificationIntervalMs - 1,
  );
  await service.verifyIfDue("owner", "openai-compatible");
  assert.equal(state.inputs.length, 1);
  assert.equal(
    (await service.list("owner")).find(
      (connection) => connection.provider === "openai-compatible",
    )?.lastCheckedAt,
    saved.lastCheckedAt,
  );
  context.mock.timers.setTime(start + providerLimits.verificationIntervalMs);
  await Promise.all(
    Array.from({ length: 5 }, () =>
      service.verifyIfDue("owner", "openai-compatible"),
    ),
  );
  assert.equal(state.inputs.length, 2);
  assert.equal(
    (await service.list("owner")).find(
      (connection) => connection.provider === "openai-compatible",
    )?.lastCheckedAt,
    new Date().toISOString(),
  );
  await state.service().verifyIfDue("owner", "openai-compatible");
  await state.service().verifyIfDue("outsider", "openai-compatible");
  assert.equal(state.inputs.length, 2);
  await service.disconnect("owner", "openai-compatible");
  context.mock.timers.setTime(
    start + 2 * providerLimits.verificationIntervalMs,
  );
  await service.verifyIfDue("owner", "openai-compatible");
  assert.equal(state.inputs.length, 2);
});

test("failed automatic checks retain their attempt time and wait a day before retrying", async (context) => {
  const start = new Date("2026-01-01T00:00:00Z").getTime();
  context.mock.timers.enable({ apis: ["Date"], now: start });
  const state = fixture();
  await state
    .service()
    .save("owner", "anthropic", { apiKey: "secret-test-key" });
  state.fail();
  context.mock.timers.setTime(start + providerLimits.verificationIntervalMs);
  await state.service().verifyIfDue("owner", "anthropic");
  const failed = anthropic(await state.service().list("owner"))!;
  assert.equal(failed.status, "error");
  assert.equal(failed.lastCheckedAt, new Date().toISOString());
  await state.service().verifyIfDue("owner", "anthropic");
  assert.equal(state.inputs.length, 2);
  context.mock.timers.setTime(
    start + 2 * providerLimits.verificationIntervalMs,
  );
  await state.service().verifyIfDue("owner", "anthropic");
  assert.equal(state.inputs.length, 3);
});

test("a pending daily refresh keeps the previous successful result visible and records the attempt first", async (context) => {
  const state = fixture();
  const service = state.service();
  await service.save("owner", "anthropic", { apiKey: "secret-test-key" });
  const record = [...state.records.values()][0]!;
  state.records.set(record.id, { ...record, lastCheckedAt: null });
  let begin!: () => void;
  let finish!: (model: string) => void;
  const started = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const result = new Promise<string>((resolve) => {
    finish = resolve;
  });
  context.mock.method(state.verifier, "verify", async () => {
    begin();
    return result;
  });
  const refresh = service.verifyIfDue("owner", "anthropic");
  await started;
  const pending = anthropic(await service.list("owner"))!;
  assert.equal(pending.status, "verified");
  assert.equal(pending.verifiedAt, record.verifiedAt?.toISOString());
  assert.ok(pending.lastCheckedAt);
  finish("test-model");
  await refresh;
  assert.equal(
    anthropic(await state.service().list("owner"))?.status,
    "verified",
  );
});

test("an xAI key always goes to the xAI API, whatever address is submitted, and is required", async () => {
  const state = fixture();
  await assert.rejects(state.service().save("owner", "xai", { apiKey: " " }), {
    code: "PROVIDER_INPUT_INVALID",
    message: "Enter your xAI API key.",
  });
  assert.equal(state.inputs.length, 0);
  const saved = await state.service().save("owner", "xai", {
    apiKey: "xai-test-key",
    baseUrl: "https://elsewhere.test/v1",
  });
  assert.equal(saved.status, "verified");
  assert.equal(saved.baseUrl, null);
  assert.deepEqual(state.inputs.at(-1), {
    credential: { apiKey: "xai-test-key" },
    baseUrl: "https://api.x.ai/v1",
    model: null,
  });
  // Leaving the key out keeps the saved one; a model choice is still checked against it.
  await state.service().save("owner", "xai", { model: "grok-fixture" });
  assert.deepEqual(state.inputs.at(-1), {
    credential: { apiKey: "xai-test-key" },
    baseUrl: "https://api.x.ai/v1",
    model: "grok-fixture",
  });
  const listed = await state.service().list("owner");
  assert.deepEqual(
    listed.map((connection) => [connection.provider, connection.configured]),
    [
      ["chatgpt", false],
      ["grok", false],
      ["anthropic", false],
      ["xai", true],
      ["openai-compatible", false],
    ],
  );
  await state.service().disconnect("owner", "xai");
  assert.equal(state.records.size, 0);
});

test("a changed API destination never receives a previously saved key implicitly", async () => {
  const state = fixture();
  await state.service().save("owner", "openai-compatible", {
    baseUrl: "http://model.local/v1/",
    apiKey: "secret-test-key",
  });
  await state
    .service()
    .save("owner", "openai-compatible", { baseUrl: "http://model.local/v1" });
  assert.equal(state.inputs.at(-1)?.credential.apiKey, "secret-test-key");
  await assert.rejects(
    state.service().save("owner", "openai-compatible", {
      baseUrl: "http://different.local/v1",
    }),
    { code: "PROVIDER_INPUT_INVALID" },
  );
  assert.equal(state.inputs.length, 2);
  await state.service().save("owner", "openai-compatible", {
    baseUrl: "http://different.local/v1",
    apiKey: "",
  });
  assert.equal(state.inputs.at(-1)?.credential.apiKey, "");
  for (const baseUrl of [
    "file:///etc/passwd",
    "https://key@example.com/v1",
    "https://example.com/v1?key=secret",
    "https://example.com/v1#fragment",
  ]) {
    await assert.rejects(
      state
        .service()
        .save("owner", "openai-compatible", { baseUrl, apiKey: "" }),
      { code: "PROVIDER_INPUT_INVALID" },
    );
  }
});

test("OAuth survives service recreation, rejects replay, and saves rotated tokens before a failed check", async () => {
  const state = fixture();
  await state.service().authorize("owner");
  const before = [...state.records.values()][0]!;
  assert.ok(
    before.encryptedPending && !before.encryptedPending.includes("verifier"),
  );
  assert.equal((await state.service().list("owner"))[0]?.configured, false);
  await assert.rejects(state.service().complete("outsider", "callback"), {
    code: "PROVIDER_AUTHORIZATION_FAILED",
  });
  state.fail();
  const result = await state.service().complete("owner", "callback");
  assert.equal(result.status, "error");
  await assert.rejects(state.service().complete("owner", "callback"), {
    code: "PROVIDER_AUTHORIZATION_FAILED",
  });
  const record = [...state.records.values()][0]!;
  const envelope = JSON.parse(
    await state.cipher.open(record.encryptedCredential),
  ) as { value: ProviderCredential };
  assert.equal(envelope.value.refreshToken, "new-refresh");
  await state.service().disconnect("owner", "chatgpt");
  const disconnected = [...state.records.values()][0]!;
  const cleared = JSON.parse(
    await state.cipher.open(disconnected.encryptedCredential),
  ) as { value: ProviderCredential };
  assert.equal(cleared.value.accessToken, undefined);
  assert.equal(cleared.value.refreshToken, undefined);
  assert.equal(cleared.value.hostId, "test-host");
  assert.equal(cleared.value.clientId, "issued");
});

test("a Grok sign-in keeps its device code private, waits for approval across restarts, and checks the plan once approved", async () => {
  const state = fixture();
  const code = await state.service().authorizeGrok("owner");
  assert.equal(code.userCode, "ABCD-1234");
  assert.ok(!JSON.stringify(code).includes("private-device-code"));
  const started = [...state.records.values()][0]!;
  assert.equal(started.provider, "grok");
  assert.equal(started.configured, false);
  assert.ok(
    started.encryptedPending &&
      !started.encryptedPending.includes("private-device-code"),
  );
  await assert.rejects(state.service().completeGrok("outsider"), {
    code: "PROVIDER_AUTHORIZATION_FAILED",
  });
  assert.deepEqual(await state.service().completeGrok("owner"), {
    status: "pending",
    intervalSeconds: 10,
  });
  // A new service instance continues from the attempt as last saved, at xAI's slower interval.
  assert.deepEqual(await state.service().completeGrok("owner"), {
    status: "pending",
    intervalSeconds: 15,
  });
  state.grok.answer = "approved";
  const done = await state.service().completeGrok("owner");
  assert.ok(done.status === "complete");
  assert.equal(done.connection.status, "verified");
  assert.equal(done.connection.account, "grok@example.test");
  assert.equal(state.inputs.at(-1)?.credential.accessToken, "grok-renewed");
  const saved = [...state.records.values()][0]!;
  assert.equal(saved.encryptedPending, null);
  assert.ok(!saved.encryptedCredential.includes("grok-access"));
  await assert.rejects(state.service().completeGrok("owner"), {
    code: "PROVIDER_AUTHORIZATION_FAILED",
  });
  const access = await state.service().access("owner", "grok");
  assert.equal(access.credential.accessToken, "grok-renewed");
  assert.equal(access.credential.apiKey, undefined);
});

test("a declined Grok code ends that attempt without replacing the saved sign-in", async () => {
  const state = fixture();
  await state.service().authorizeGrok("owner");
  state.grok.answer = "approved";
  await state.service().completeGrok("owner");
  await state.service().authorizeGrok("owner");
  const pending = [...state.records.values()][0]!;
  assert.ok(pending.encryptedPending);
  assert.equal(pending.configured, true);
  state.grok.answer = "declined";
  await assert.rejects(state.service().completeGrok("owner"), {
    message: "Grok sign-in was declined.",
  });
  const kept = (await state.service().list("owner")).find(
    (connection) => connection.provider === "grok",
  )!;
  assert.equal(kept.status, "verified");
  assert.equal(kept.account, "grok@example.test");
  assert.equal([...state.records.values()][0]!.encryptedPending, null);
  await assert.rejects(state.service().completeGrok("owner"), {
    code: "PROVIDER_AUTHORIZATION_FAILED",
  });
});

test("disconnecting Grok revokes its sign-in and removes the connection, saying so when xAI can't confirm", async () => {
  const state = fixture();
  await state.service().authorizeGrok("owner");
  state.grok.answer = "approved";
  await state.service().completeGrok("owner");
  assert.deepEqual(await state.service().disconnect("owner", "grok"), {
    message: null,
  });
  assert.equal(state.grok.revoked.at(-1)?.refreshToken, "grok-refresh");
  assert.equal(state.records.size, 0);
  await state.service().authorizeGrok("owner");
  await state.service().completeGrok("owner");
  state.grok.revokes = false;
  const { message } = await state.service().disconnect("owner", "grok");
  assert.match(message ?? "", /xAI account settings/);
  assert.equal(state.records.size, 0);
  await assert.rejects(state.service().access("owner", "grok"), {
    code: "PROVIDER_INACTIVE",
  });
  // An unfinished sign-in can be abandoned too.
  state.grok.revokes = true;
  await state.service().authorizeGrok("owner");
  assert.deepEqual(await state.service().disconnect("owner", "grok"), {
    message: null,
  });
  assert.equal(state.records.size, 0);
});
