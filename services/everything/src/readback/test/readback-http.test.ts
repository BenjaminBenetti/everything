import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import {
  context as telemetryContext,
  SpanKind,
  trace,
} from "@opentelemetry/api";
import { isTracingSuppressed } from "@opentelemetry/core";
import type { ReadbackSetting } from "@everything/conversation-contracts/readback";
import { ApiDocumentationService } from "../../api-documentation/service/api-documentation-service.js";
import { createHttpApplication } from "../../application/factory/http-application.js";
import { RuntimeAdmission } from "../../backup/adapter/runtime-admission.js";
import {
  exportedText,
  startInMemoryTelemetry,
} from "../../telemetry/test/telemetry-fixtures.js";
import { HttpGrokSpeech } from "../adapter/http-grok-speech.js";
import { ModelActionRewriter } from "../adapter/model-action-rewriter.js";
import { ReadbackChangedError } from "../error/readback-errors.js";
import type { ReadbackStore } from "../interface/readback-repository.js";
import type { StoredReadback } from "../model/readback.js";
import { barrier } from "./listening-fixture.js";
import { ListeningService } from "../service/listening-service.js";
import { ReadbackService } from "../service/readback-service.js";
import { silence } from "./audio-fixture.js";
import { syntheticModel } from "./action-fixture.js";

const origin = "https://everything.test";
const cookie = "__Host-everything-session=owner";
const headers = { cookie, origin };
const base = "/v1/readback";
const agentId = randomUUID();
const otherId = randomUUID();
const channelId = randomUUID();
const channelRevision = randomUUID();
const messageId = randomUUID();
const userId = randomUUID();
const actionId = randomUUID();
const longId = randomUUID();
const channelPost = randomUUID();
const voice = { provider: "grok", voiceId: "voice:1" } as const;
const choice = { ...voice, rewriteActions: false };
const createdAt = "2026-01-01T00:00:00.000Z";

/** Any access to text inference, tools, profiles or unrelated capabilities is a failure. */
function unused<T>(): T {
  return new Proxy(
    {},
    {
      get: (_target, property) => () =>
        assert.fail("Unexpected call: " + String(property)),
    },
  ) as T;
}

/** Compose the real protected API, use cases and speech adapter with synthetic logs and transport. */
async function fixture(context: TestContext, rejectSpeech = false) {
  const settings = new Map<string, StoredReadback>();
  const published = new Map<string, string>([
    [messageId, "Hello *waves* **there**."],
    [userId, "USER PRIVATE"],
    [actionId, "*waves*"],
    [longId, "a".repeat(2000)],
  ]);
  const accesses: string[] = [];
  const posts: { text: string; voice_id: string }[] = [];
  const hold = barrier();
  const pending = barrier();
  const cancelled = barrier();
  let slow = false;
  let beforeListing: (() => void) | undefined;
  let reset = false;
  const speech = new HttpGrokSpeech(
    {
      async access(owner, provider) {
        assert.equal(owner, "owner");
        accesses.push(provider);
        return {
          credential: { accessToken: "fixture-grok", apiKey: "fixture-key" },
          baseUrl: null,
          model: null,
        };
      },
    },
    async (_url, init) => {
      if (init?.method === "GET") {
        beforeListing?.();
        return Response.json({
          voices: [
            { voice_id: voice.voiceId, name: "One" },
            { voice_id: "two", name: "Two" },
          ],
        });
      }
      posts.push(JSON.parse(String(init?.body)));
      if (rejectSpeech)
        return new Response("PRIVATE_UPSTREAM_MARKER", {
          status: 503,
          headers: { "retry-after": "60" },
        });
      if (slow) {
        init?.signal?.addEventListener("abort", cancelled.resolve, {
          once: true,
        });
        pending.resolve();
        await hold.promise;
      }
      return new Response(new Uint8Array(silence()), {
        headers: { "content-type": "audio/mpeg" },
      });
    },
  );
  const store: ReadbackStore = {
    async list({ ownerId }) {
      return [...settings.values()].filter((item) => item.ownerId === ownerId);
    },
    async getById({ ownerId }, id) {
      const found = settings.get(id);
      return found?.ownerId === ownerId ? found : undefined;
    },
    async set({ ownerId }, id, revision, next) {
      assert.equal(ownerId, "owner");
      if ((settings.get(id)?.revision ?? null) !== revision)
        throw new ReadbackChangedError();
      if (!next) settings.delete(id);
      else
        settings.set(id, {
          id,
          ownerId,
          createdAt,
          ...next,
          revision: randomUUID(),
        });
    },
  };
  const listening = new ListeningService(store, {
    async getById({ ownerId }, id) {
      if (ownerId !== "owner" || id !== channelId) return;
      return {
        ownerId,
        id,
        name: "Channel",
        createdAt,
        followUpLimit: 1,
        memberIds: [agentId, otherId],
        revision: channelRevision,
      };
    },
  });
  context.after(() => listening.clear());
  const model = syntheticModel();
  const lookups: string[] = [];
  const readback = new ReadbackService(
    store,
    {
      async getById(scope, id) {
        if (
          reset ||
          scope.ownerId !== "owner" ||
          scope.agentId !== agentId ||
          !published.has(id)
        )
          return;
        return {
          id,
          createdAt,
          role: id === userId ? "user" : "assistant",
          attachments: [],
          text: published.get(id)!,
        };
      },
    },
    {
      async getById(scope, id) {
        if (
          scope.ownerId !== "owner" ||
          scope.channelId !== channelId ||
          ![userId, channelPost].some((key) => key === id)
        )
          return;
        return {
          id,
          createdAt,
          sender:
            id === userId
              ? null
              : { id: otherId, name: "Second", avatarId: "avatar-01" },
          text: "Published *smiles* answer",
        };
      },
    },
    speech,
    listening,
    new ModelActionRewriter(
      {
        async getById({ ownerId }, id) {
          lookups.push(id);
          if (ownerId !== "owner") return;
          return {
            inference: {
              provider: "anthropic",
              model: "fixture",
              effort: "off",
            },
          };
        },
      },
      model,
    ),
  );
  const gate = new RuntimeAdmission();
  const documentation = new ApiDocumentationService();
  const app = await createHttpApplication({
    publicOrigin: origin,
    chatGptRedirectUri: "http://127.0.0.1/callback",
    apiDocumentation: documentation,
    readback,
    runtimeAdmission: gate,
    verifier: {
      verify: async (token) => {
        if (token === "invalid") throw new Error();
        return { subject: token };
      },
    },
    sessions: {
      signIn: unused(),
      signOut: unused(),
      resolve: async (handle) =>
        handle === "owner" || handle === "other"
          ? {
              accessToken: handle,
              profile: { subject: handle, displayName: "Test" },
            }
          : undefined,
    },
    keys: unused(),
    credentialGrants: unused(),
    credentialRollouts: unused(),
    providers: unused(),
    models: unused(),
    agents: unused(),
    agentActivity: unused(),
    profiles: unused(),
    removal: unused(),
    conversations: unused(),
    attachments: unused(),
    subagents: unused(),
    updates: unused(),
    upgrades: unused(),
    artifacts: unused(),
    workers: unused(),
    generalSettings: unused(),
    teammateOrder: unused(),
    workspaces: unused(),
    workspaceActivity: unused(),
    voice: unused(),
    voiceStreams: unused(),
    telemetry: unused(),
    readiness: async () => {},
  });
  context.after(async () => {
    hold.resolve();
    await app.close();
  });
  const preview = {
    url: base + "/preview",
    method: "POST" as const,
    headers,
    payload: voice,
  };
  const save = {
    url: base + "/settings/" + agentId,
    method: "PUT" as const,
    headers,
    payload: { revision: null, voice: choice },
  };
  const message = {
    url: base + "/messages",
    method: "POST" as const,
    headers,
    payload: { agentId, messageId, part: 0, revision: randomUUID() },
  };
  return {
    app,
    readback,
    listening,
    model: model.state,
    lookups,
    published,
    preview,
    save,
    message,
    documentation,
    accesses,
    posts,
    settings,
    gate,
    pending,
    cancelled,
    hold,
    slow: () => {
      slow = true;
    },
    onList: (callback: () => void) => {
      beforeListing = callback;
    },
    reset: () => {
      reset = true;
    },
  };
}

test("no delegated identity, bearer fallback, foreign origin, unknown query or extra text on any readback route", async (context) => {
  const { app, preview, save, message, accesses, posts, documentation } =
    await fixture(context);
  for (const route of [
    preview,
    save,
    message,
    {
      url: base + "/listening",
      method: "POST" as const,
      payload: { agentId, revision: randomUUID() },
    },
    { url: base + "/listening/" + randomUUID(), method: "PUT" as const },
    { url: base + "/listening/" + randomUUID(), method: "DELETE" as const },
    { url: base + "/settings", method: "GET" as const },
    { url: base + "/voices/grok", method: "GET" as const },
  ]) {
    for (const invalid of [
      {},
      { cookie, authorization: "Basic bad" },
      { ...headers, authorization: "Bearer invalid" },
      { ...headers, authorization: "" },
    ]) {
      assert.equal(
        (await app.inject({ ...route, headers: invalid })).statusCode,
        401,
      );
    }
    for (const forbidden of [
      { authorization: "Bearer owner" },
      { ...headers, authorization: "Bearer owner" },
      { ...headers, origin: "https://different.test" },
      { ...headers, "sec-fetch-site": "same-site" },
    ]) {
      const response = await app.inject({ ...route, headers: forbidden });
      assert.equal(response.statusCode, 403);
      assert.equal(response.headers["cache-control"], "private, no-store");
    }
    if (route.method !== "GET")
      assert.equal(
        (await app.inject({ ...route, headers: { cookie } })).statusCode,
        403,
      );
    assert.equal(
      (
        await app.inject({
          ...route,
          headers,
          url: route.url + "?text=PRIVATE_QUERY_MARKER",
        })
      ).statusCode,
      400,
    );
  }
  assert.deepEqual(documentation.read({ path: base }).paths, {});
  for (const route of [save, preview, message]) {
    for (const addition of [
      { ownerId: "other" },
      { text: "PRIVATE_BODY_MARKER" },
      { baseUrl: "https://untrusted.test" },
      { model: "arbitrary" },
      { skipActions: true },
      { rewriteActions: true },
    ]) {
      assert.equal(
        (
          await app.inject({
            ...route,
            payload: { ...route.payload, ...addition },
          })
        ).statusCode,
        400,
      );
    }
  }
  for (const addition of [
    { channelId },
    { part: -1 },
    { part: 48 },
    { part: 0.5 },
    { part: "0" },
    { messageId: "../" },
    { senderId: otherId },
    { provider: "xai" },
  ])
    assert.equal(
      (
        await app.inject({
          ...message,
          payload: { ...message.payload, ...addition },
        })
      ).statusCode,
      400,
    );
  for (const addition of [
    { voiceId: "" },
    { voiceId: "/bad/path" },
    { voiceId: "x".repeat(129) },
    { provider: "anthropic" },
  ])
    assert.equal(
      (await app.inject({ ...preview, payload: { ...voice, ...addition } }))
        .statusCode,
      400,
    );
  assert.equal(
    (
      await app.inject({
        ...message,
        payload: { ...message.payload, text: "x".repeat(1100) },
      })
    ).statusCode,
    413,
  );
  assert.equal(
    (await app.inject({ url: base + "/voices/other", headers })).statusCode,
    400,
  );
  assert.deepEqual(accesses, []);
  assert.deepEqual(posts, []);
});

test("browser reservations require the actual saved voices, grant no speech access and expire on maintenance", async (context) => {
  const { app, listening, settings, gate, accesses, posts } =
    await fixture(context);
  const first = { agentId, revision: randomUUID() };
  const second = { agentId: otherId, revision: randomUUID() };
  const request = {
    method: "POST" as const,
    url: base + "/listening",
    headers,
    payload: first,
  };
  const foreign = { ...headers, cookie: "__Host-everything-session=other" };
  assert.equal((await app.inject(request)).statusCode, 409);
  for (const item of [first, second])
    settings.set(item.agentId, {
      id: item.agentId,
      revision: item.revision,
      ownerId: "owner",
      ...choice,
      voiceName: "Fixture",
      createdAt,
    });
  const channel = {
    channelId,
    revision: channelRevision,
    voices: [first, second],
  };
  for (const payload of [
    { ...first, text: "UNTRUSTED" },
    { ...first, channelId },
    { ...channel, voices: [] },
    { ...channel, voices: [{ ...first, prompt: "UNTRUSTED" }] },
    { ...channel, ownerId: "other" },
  ])
    assert.equal((await app.inject({ ...request, payload })).statusCode, 400);
  for (const payload of [
    { ...first, revision: randomUUID() },
    { ...channel, voices: [first] },
    { ...channel, voices: [first, first] },
    { ...channel, voices: [first, { ...second, agentId: randomUUID() }] },
    { ...channel, channelId: randomUUID() },
    { ...channel, revision: randomUUID() },
  ])
    assert.equal((await app.inject({ ...request, payload })).statusCode, 409);
  for (const payload of [channel, first])
    assert.equal(
      (await app.inject({ ...request, payload, headers: foreign })).statusCode,
      409,
    );
  const prepared = await app.inject({ ...request, payload: channel });
  assert.equal(prepared.statusCode, 201);
  assert.deepEqual(Object.keys(prepared.json()), ["id"]);
  assert.equal(prepared.headers["cache-control"], "private, no-store");
  const url = request.url + "/" + prepared.json().id;
  const renew = { method: "PUT" as const, url, headers };
  const stop = { ...renew, method: "DELETE" as const };
  assert.equal(await listening.active("owner", agentId, channelId), false);
  for (const operation of [renew, stop])
    assert.equal(
      (await app.inject({ ...operation, payload: { text: "UNTRUSTED" } }))
        .statusCode,
      400,
    );
  assert.equal(
    (await app.inject({ ...renew, headers: foreign })).statusCode,
    409,
  );
  assert.equal((await app.inject(renew)).statusCode, 204);
  assert.equal(
    (await app.inject({ ...stop, headers: foreign })).statusCode,
    204,
  );
  for (const id of [agentId, otherId]) {
    assert.equal(await listening.active("owner", id, channelId), true);
    assert.equal(await listening.active("owner", id), false);
    assert.equal(await listening.active("other", id, channelId), false);
  }
  assert.equal((await app.inject(stop)).statusCode, 204);
  assert.equal((await app.inject(renew)).statusCode, 409);
  const direct = {
    ...renew,
    url: request.url + "/" + (await app.inject(request)).json().id,
  };
  assert.equal((await app.inject(direct)).statusCode, 204);
  assert.equal(await listening.active("owner", agentId), true);
  await gate.park();
  gate.unpark();
  assert.equal(await listening.active("owner", agentId), false);
  assert.equal((await app.inject(direct)).statusCode, 409);
  assert.deepEqual(accesses, []);
  assert.deepEqual(posts, []);
});

test("a preview is explicit, owner-specific and pinned to one connection, settings reads, saves and clearing never synthesize", async (context) => {
  const { app, preview, save, accesses, posts, settings, lookups } =
    await fixture(context);
  const get = { url: base + "/settings", headers: { cookie } };
  assert.deepEqual((await app.inject(get)).json(), { settings: [] });
  for (const old of [
    voice,
    { ...choice, voiceName: "Untrusted" },
    { ...voice, skipActions: true },
    { ...voice, skipActions: false },
    { ...choice, skipActions: false },
    { ...choice, rewriteActions: "true" },
  ]) {
    assert.equal(
      (await app.inject({ ...save, payload: { voice: old, revision: null } }))
        .statusCode,
      400,
    );
  }
  assert.equal(
    (await app.inject(save)).json().code,
    "READBACK_PREVIEW_REQUIRED",
  );
  assert.deepEqual(accesses, []);
  assert.equal(
    (
      await app.inject({ url: base + "/voices/grok", headers: { cookie } })
    ).json().voices[0].name,
    "One",
  );
  assert.deepEqual(posts, []);
  const sample = await app.inject(preview);
  assert.equal(sample.statusCode, 200);
  assert.equal(sample.headers["content-type"], "audio/mpeg");
  assert.equal(sample.headers["cache-control"], "private, no-store");
  assert.deepEqual(sample.rawPayload, silence());
  assert.equal((await app.inject(preview)).statusCode, 429);
  for (const replacement of [
    { ...choice, provider: "xai" },
    { ...choice, voiceId: "two" },
  ]) {
    assert.equal(
      (
        await app.inject({
          ...save,
          payload: { revision: null, voice: replacement },
        })
      ).json().code,
      "READBACK_PREVIEW_REQUIRED",
    );
  }
  assert.equal(
    (
      await app.inject({
        ...save,
        headers: { ...headers, cookie: "__Host-everything-session=other" },
      })
    ).statusCode,
    409,
  );
  assert.equal((await app.inject(save)).statusCode, 204);
  assert.equal((await app.inject(save)).json().code, "READBACK_CHANGED");
  const revision = settings.get(agentId)!.revision;
  assert.deepEqual((await app.inject(get)).json(), {
    settings: [{ agentId, ...choice, voiceName: "One", revision }],
  });
  assert.deepEqual(
    (
      await app.inject({
        ...get,
        headers: { cookie: "__Host-everything-session=other" },
      })
    ).json(),
    { settings: [] },
  );
  assert.equal(
    (
      await app.inject({
        ...save,
        payload: { voice: { ...choice, rewriteActions: true }, revision },
      })
    ).statusCode,
    204,
  );
  assert.equal((await app.inject(get)).json().settings[0].rewriteActions, true);
  assert.notEqual(settings.get(agentId)!.revision, revision);
  assert.equal(
    (
      await app.inject({
        ...save,
        payload: { voice: null, revision: settings.get(agentId)!.revision },
      })
    ).statusCode,
    204,
  );
  assert.deepEqual((await app.inject(get)).json(), { settings: [] });
  assert.equal(
    (await app.inject(save)).json().code,
    "READBACK_PREVIEW_REQUIRED",
  );
  assert.deepEqual(accesses, ["grok", "grok"]);
  assert.equal(posts.length, 1);
  assert.deepEqual(lookups, []);
});

test("replace a voice repeatedly from the owner's current catalog without synthesis or model access", async (context) => {
  const { app, save, settings, accesses, posts, lookups, onList, readback } =
    await fixture(context);
  const original = {
    ...choice,
    id: agentId,
    ownerId: "owner",
    voiceName: "Old name",
    revision: randomUUID(),
    createdAt,
    rewriteActions: true,
  };
  settings.set(agentId, original);
  const change = (voiceId: string) => ({
    ...save,
    payload: {
      revision: settings.get(agentId)!.revision,
      voice: { ...choice, voiceId, rewriteActions: true },
    },
  });
  const first = change("two");
  assert.equal(
    (
      await app.inject({
        ...first,
        headers: { ...headers, cookie: "__Host-everything-session=other" },
      })
    ).json().code,
    "READBACK_CHANGED",
  );
  assert.deepEqual(accesses, []);
  assert.equal(
    (await app.inject(change("unknown"))).json().code,
    "READBACK_VOICE_UNAVAILABLE",
  );
  assert.equal(settings.get(agentId), original);
  for (const [voiceId, voiceName] of [
    ["two", "Two"],
    [voice.voiceId, "One"],
  ] as const) {
    const request = change(voiceId);
    assert.equal((await app.inject(request)).statusCode, 204);
    const saved = settings.get(agentId)!;
    assert.notEqual(saved.revision, request.payload.revision);
    assert.deepEqual(saved, {
      ...original,
      voiceId,
      voiceName,
      revision: saved.revision,
    });
  }
  assert.equal((await app.inject(first)).json().code, "READBACK_CHANGED");
  assert.deepEqual(accesses, ["grok", "grok", "grok"]);

  // Cancellation, catalog failure and a competing edit during discovery all prevent the write.
  const { revision, voice: next } = change("two").payload;
  const browser = new AbortController();
  onList(() => browser.abort());
  await assert.rejects(
    readback.save("owner", agentId, revision, next, browser.signal),
    { code: "READBACK_UNAVAILABLE" },
  );
  onList(() => {
    throw new Error("Catalog offline");
  });
  assert.equal(
    (await app.inject(change("two"))).json().code,
    "READBACK_UNAVAILABLE",
  );
  assert.equal(settings.get(agentId)?.revision, revision);
  const competing = { ...original, revision: randomUUID() };
  onList(() => settings.set(agentId, competing));
  assert.equal(
    (await app.inject(change("two"))).json().code,
    "READBACK_CHANGED",
  );
  assert.equal(settings.get(agentId), competing);
  assert.deepEqual(posts, []);
  assert.deepEqual(lookups, []);
});

test("switching a saved voice to the separately billed connection requires its exact preview", async (context) => {
  const { app, save, preview, settings, posts, accesses } =
    await fixture(context);
  assert.equal((await app.inject(preview)).statusCode, 200);
  assert.equal((await app.inject(save)).statusCode, 204);
  const revision = settings.get(agentId)!.revision;
  const api = { ...voice, provider: "xai" };
  const switchTo = (voiceId: string) =>
    app.inject({
      ...save,
      payload: { revision, voice: { ...choice, ...api, voiceId } },
    });
  assert.equal(
    (await switchTo(api.voiceId)).json().code,
    "READBACK_PREVIEW_REQUIRED",
  );
  assert.equal(
    (await app.inject({ ...preview, payload: api })).statusCode,
    200,
  );
  assert.equal(
    (await switchTo("two")).json().code,
    "READBACK_PREVIEW_REQUIRED",
  );
  context.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  context.mock.timers.tick(10 * 60_000);
  assert.equal(
    (await switchTo(api.voiceId)).json().code,
    "READBACK_PREVIEW_REQUIRED",
  );
  assert.equal(
    (await app.inject({ ...preview, payload: api })).statusCode,
    200,
  );
  assert.equal((await switchTo(api.voiceId)).statusCode, 204);
  assert.equal(settings.get(agentId)?.provider, "xai");
  assert.deepEqual(accesses, ["grok", "xai", "xai"]);
  assert.equal(posts.length, 3);
});

test("only an active opted-in publication can rewrite, with no generated text or model error in the response", async (context) => {
  const {
    app,
    message,
    settings,
    listening,
    model,
    posts,
    published,
    lookups,
  } = await fixture(context);
  const { revision } = message.payload;
  settings.set(agentId, {
    ...choice,
    voiceName: "One",
    id: agentId,
    ownerId: "owner",
    revision,
    createdAt,
    rewriteActions: true,
  });
  assert.equal((await app.inject(message)).statusCode, 409);
  const id = await listening.reserve("owner", { agentId, revision });
  await listening.renew("owner", id);
  assert.deepEqual(lookups, []);
  const spoken = await app.inject(message);
  assert.equal(spoken.statusCode, 200);
  assert.deepEqual(spoken.rawPayload, silence());
  assert.equal(spoken.headers["cache-control"], "private, no-store");
  assert.equal(posts[0]?.text, "Hello — I wave — there.");
  assert.equal((await app.inject(message)).statusCode, 429);
  assert.equal(model.calls.length, 1);
  assert.equal(published.get(messageId), "Hello *waves* **there**.");
  model.finish = async () => {
    throw new Error("PRIVATE_MODEL_FAILURE");
  };
  const skipped = await app.inject({
    ...message,
    payload: { ...message.payload, messageId: actionId },
  });
  assert.equal(skipped.statusCode, 204);
  assert.equal(skipped.body, "");
  assert.equal(model.calls.length, 2);
  assert.equal(posts.length, 1);
});

test("resolve saved DM assistant and public channel sender only, skip empty speech, reject stale settings and duplicates", async (context) => {
  const { app, message, accesses, posts, settings } = await fixture(context);
  const { revision } = message.payload;
  settings.set(agentId, {
    ...choice,
    voiceName: "One",
    id: agentId,
    ownerId: "owner",
    revision,
    createdAt,
  });
  const second: ReadbackSetting = {
    agentId: otherId,
    provider: "xai",
    voiceId: "two",
    voiceName: "Two",
    rewriteActions: false,
    revision: randomUUID(),
  };
  settings.set(otherId, {
    ...second,
    id: otherId,
    ownerId: "owner",
    createdAt,
  });
  const channel = {
    channelId,
    messageId: channelPost,
    part: 0,
    revision: second.revision,
  };
  for (const payload of [
    { ...message.payload, messageId: userId },
    { ...message.payload, agentId: otherId },
    { ...message.payload, messageId: channelPost },
    { ...message.payload, messageId: randomUUID() },
    { ...channel, messageId: userId },
    { ...channel, messageId },
    { ...channel, channelId: randomUUID() },
  ])
    assert.equal((await app.inject({ ...message, payload })).statusCode, 404);
  for (const payload of [message.payload, channel]) {
    assert.equal(
      (
        await app.inject({
          ...message,
          payload,
          headers: { ...headers, cookie: "__Host-everything-session=other" },
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          ...message,
          payload: { ...payload, revision: randomUUID() },
        })
      ).statusCode,
      409,
    );
  }
  assert.equal(
    (await app.inject({ ...message, payload: { ...message.payload, part: 2 } }))
      .statusCode,
    422,
  );
  assert.equal(
    (
      await app.inject({
        ...message,
        payload: { ...message.payload, messageId: actionId },
      })
    ).statusCode,
    204,
  );
  assert.deepEqual(accesses, []);
  const spoken = await app.inject(message);
  assert.equal(spoken.headers["cache-control"], "private, no-store");
  assert.equal(spoken.headers["content-type"], "audio/mpeg");
  assert.equal(spoken.headers["x-readback-parts"], "1");
  assert.deepEqual(spoken.rawPayload, silence());
  assert.equal((await app.inject(message)).statusCode, 429);
  assert.equal(
    (await app.inject({ ...message, payload: channel })).statusCode,
    200,
  );
  assert.deepEqual(posts, [
    { voice_id: voice.voiceId, text: "Hello there.", language: "auto" },
    { voice_id: "two", text: "Published answer", language: "auto" },
  ]);
  assert.deepEqual(accesses, ["grok", "xai"]);
  for (let part = 0; part < 2; part++) {
    const long = await app.inject({
      ...message,
      payload: { ...message.payload, messageId: longId, part },
    });
    assert.equal(long.headers["x-readback-parts"], "2");
  }
  assert.equal(posts.at(-1)?.text, "a".repeat(500));
});

test("replay after mute uses only the saved literal cues at the mocked Grok boundary and never pays for empty speech", async (context) => {
  const { app, listening, message, settings, published, accesses, posts } =
    await fixture(context);
  const { revision } = message.payload;
  settings.set(agentId, {
    ...choice,
    id: agentId,
    ownerId: "owner",
    revision,
    createdAt,
    voiceName: "One",
  });
  const id = await listening.reserve("owner", { agentId, revision });
  await listening.renew("owner", id);
  const tagged =
    "Wait… [pause] <whisper>Did you hear that👂?</whisper> *leans [laugh] in* 🌙";
  published.set(messageId, tagged);
  listening.revoke("owner", id);
  assert.deepEqual(accesses, []);
  for (const text of [
    "👋🏽❤️🇯🇵",
    "[pause] <soft>👩‍💻</soft> *waves*",
    "<soft>[pause] *waves*</soft>",
    "[giggle] [sigh]",
    "*[pause] <soft>nods</soft>*",
    "`LOCAL_CODE [laugh]`",
    "~~~\n<soft>LOCAL_CODE</soft>\n~~~",
    "![private](file.png) [pause]",
  ]) {
    const key = randomUUID();
    published.set(key, text);
    const skipped = await app.inject({
      ...message,
      payload: { ...message.payload, messageId: key },
    });
    assert.equal(skipped.statusCode, 204, text);
  }
  assert.deepEqual(accesses, []);
  assert.equal(posts.length, 0);
  assert.equal((await app.inject(message)).statusCode, 200);
  assert.deepEqual(posts, [
    {
      voice_id: voice.voiceId,
      text: "Wait… [pause] <whisper>Did you hear that?</whisper>",
      language: "auto",
    },
  ]);
  assert.equal(published.get(messageId), tagged);
  assert.equal(await listening.active("owner", agentId), false);
  const extra = randomUUID();
  published.set(
    extra,
    "[pause](url) &lt;slow&gt;Hi&lt;/slow&gt; [pa**us**e] <soft>**OK**</soft> `LOCAL_CODE`",
  );
  assert.equal(
    (
      await app.inject({
        ...message,
        payload: { ...message.payload, messageId: extra },
      })
    ).statusCode,
    200,
  );
  assert.equal(posts.at(-1)?.text, "pause Hi pause <soft>OK</soft>");
});

test("a reset or voice change while listing the catalog prevents sending message text", async (context) => {
  const { app, message, onList, reset, settings, posts } =
    await fixture(context);
  const setting = {
    ...choice,
    voiceName: "One",
    id: agentId,
    ownerId: "owner",
    revision: message.payload.revision,
    createdAt,
  };
  settings.set(agentId, setting);
  onList(() =>
    settings.set(agentId, {
      ...setting,
      provider: "xai",
      revision: randomUUID(),
    }),
  );
  assert.equal((await app.inject(message)).json().code, "READBACK_CHANGED");
  settings.set(agentId, setting);
  onList(reset);
  assert.equal(
    (
      await app.inject({
        ...message,
        payload: { ...message.payload, messageId: longId },
      })
    ).json().code,
    "READBACK_MISSING",
  );
  assert.deepEqual(posts, []);
});

test("a second paid operation never queues and maintenance waits for active work", async (context) => {
  const { app, preview, save, gate, slow, pending, hold, posts } =
    await fixture(context);
  slow();
  const first = app.inject(preview);
  await pending.promise;
  assert.equal((await app.inject(preview)).statusCode, 429);
  let parked = false;
  const drain = gate.park().then(() => {
    parked = true;
  });
  assert.equal((await app.inject(preview)).statusCode, 503);
  assert.equal(parked, false);
  hold.resolve();
  assert.equal((await first).statusCode, 200);
  await drain;
  assert.equal(parked, true);
  assert.equal(posts.length, 1);
  gate.unpark();
  assert.equal(
    (await app.inject(save)).json().code,
    "READBACK_PREVIEW_REQUIRED",
  );
});

test(
  "a browser disconnect after upload aborts a real pending response and cannot verify a preview",
  {
    skip: process.env.READBACK_TEST_LOOPBACK !== "1",
    timeout: 10_000,
  },
  async (context) => {
    const { app, preview, save, posts, slow, pending, cancelled, hold } =
      await fixture(context);
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const browser = new AbortController();
    slow();
    const response = fetch(address + preview.url, {
      method: preview.method,
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(preview.payload),
      signal: browser.signal,
      redirect: "error",
    });
    await Promise.race([
      pending.promise,
      response.then((result) =>
        assert.fail("Unexpected early HTTP response " + result.status),
      ),
    ]);
    browser.abort();
    await assert.rejects(response, { name: "AbortError" });
    await cancelled.promise;
    hold.resolve();
    assert.equal(
      (await app.inject(save)).json().code,
      "READBACK_PREVIEW_REQUIRED",
    );
    assert.equal(posts.length, 1);
  },
);

test("rate limiting is applied before provider work, per verified owner", async (context) => {
  const { app, preview, posts, accesses } = await fixture(context);
  for (let index = 0; index < 30; index++) {
    const payload = { ...voice, voiceId: "unavailable-" + index };
    assert.equal((await app.inject({ ...preview, payload })).statusCode, 422);
  }
  assert.equal((await app.inject(preview)).statusCode, 429);
  assert.equal(accesses.length, 30);
  assert.deepEqual(posts, []);
});

test("request diagnostics omit query, speech text, credentials and provider errors with content logging enabled", async (context) => {
  const telemetry = startInMemoryTelemetry({
    includeErrorText: true,
    includeContent: true,
  });
  context.after(() => telemetry.runtime.shutdown());
  const { app, message, settings, onList, posts, model, listening } =
    await fixture(context, true);
  settings.set(agentId, {
    ...choice,
    voiceName: "One",
    id: agentId,
    ownerId: "owner",
    revision: message.payload.revision,
    createdAt,
    rewriteActions: true,
  });
  const id = await listening.reserve("owner", {
    agentId,
    revision: message.payload.revision,
  });
  await listening.renew("owner", id);
  let modelSuppressed = false;
  model.finish = async () => {
    modelSuppressed = isTracingSuppressed(telemetryContext.active());
    throw new Error("PRIVATE_MODEL_RESPONSE");
  };
  let suppressed = false;
  onList(() => {
    suppressed = isTracingSuppressed(telemetryContext.active());
  });
  const tracer = trace.getTracer("readback-test");
  for (const query of ["?text=PRIVATE_QUERY_MARKER", ""]) {
    const target = message.url + query;
    await tracer.startActiveSpan(
      "POST",
      {
        kind: SpanKind.SERVER,
        attributes: {
          "http.method": "POST",
          "http.target": target,
          "url.full": origin + target,
        },
      },
      async (span) => {
        const response = await app.inject({ ...message, url: target });
        assert.equal(response.statusCode, query ? 400 : 502);
        assert.doesNotMatch(response.body, /PRIVATE|fixture-|Hello/);
        span.setAttribute("http.status_code", response.statusCode);
        span.end();
      },
    );
  }
  assert.equal(posts[0]?.text, "Hello there.");
  assert.ok(suppressed);
  assert.ok(modelSuppressed);
  const text = exportedText(await telemetry.collect());
  assert.match(text, /READBACK_UNAVAILABLE/);
  assert.doesNotMatch(
    text,
    /PRIVATE|Hello|waves|fixture-grok|fixture-key|api\.x\.ai/,
  );
});
