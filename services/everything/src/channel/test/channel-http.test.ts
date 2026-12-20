import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type {
  Channel,
  ChannelSnapshot,
} from "@everything/conversation-contracts/channel";
import { PostgresAgentRepository } from "../../agent/repository/postgres-agent-repository.js";
import { ApiDocumentationService } from "../../api-documentation/service/api-documentation-service.js";
import { createHttpApplication } from "../../application/factory/http-application.js";
import { RuntimeAdmission } from "../../backup/adapter/runtime-admission.js";
import { PostgresChannelRepository } from "../repository/postgres-channel-repository.js";
import { PostgresChannelMessageRepository } from "../repository/postgres-channel-message-repository.js";
import { ChannelService } from "../service/channel-service.js";
import { channelDatabase, skipDatabase } from "./channel-database.js";

/** Make accidental calls to unrelated services fail loudly. */
function unused<T>(): T {
  return new Proxy(
    {},
    {
      get: (_target, key) => () =>
        assert.fail("Unexpected call to " + String(key)),
    },
  ) as T;
}

test(
  "production gateway requires browser ownership, strict origin, exact channel schemas and maintenance drain",
  { skip: skipDatabase, timeout: 20000 },
  async (context) => {
    const db = await channelDatabase(context);
    const agents = new PostgresAgentRepository(db);
    const a = await agents.create(
      { ownerId: "owner" },
      { name: "Avery", systemPrompt: "PRIVATE" },
    );
    const foreign = await agents.create(
      { ownerId: "other" },
      { name: "Blair", systemPrompt: "PRIVATE" },
    );
    const gate = new RuntimeAdmission();
    let aborted = false;
    const channels = new ChannelService(
      new PostgresChannelRepository(db),
      new PostgresChannelMessageRepository(db),
      {
        async respond(_agent, turn, signal) {
          await turn.sendMessage("Public");
          if (!signal.aborted)
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
          aborted = true;
        },
        async forget() {},
      },
    );
    const origin = "https://everything.test";
    const documentation = new ApiDocumentationService();
    const app = await createHttpApplication({
      publicOrigin: origin,
      chatGptRedirectUri: "http://127.0.0.1/callback",
      apiDocumentation: documentation,
      channels,
      runtimeAdmission: gate,
      verifier: { verify: async (token: string) => ({ subject: token }) },
      sessions: {
        signIn: unused(),
        signOut: unused(),
        resolve: async (handle?: string) =>
          handle === "owner" || handle === "other"
            ? {
                accessToken: handle,
                profile: { subject: handle, displayName: "Fixture" },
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
      await channels.close();
      await app.close();
    });
    const cookie = "__Host-everything-session=owner";
    const headers = { origin, cookie };
    const url = "/v1/channels";
    const payload = { name: "Planning", memberIds: [a.id] };
    const post = { url, method: "POST" as const, headers, payload };
    assert.equal((await app.inject(url)).statusCode, 401);
    assert.deepEqual(documentation.read({ path: url }).paths, {});
    for (const invalid of [
      { authorization: "Bearer owner" },
      { ...headers, authorization: "Bearer owner" },
      { cookie, origin: "https://elsewhere.test" },
      { cookie, origin, "sec-fetch-site": "same-site" },
    ]) {
      assert.equal(
        (await app.inject({ url, headers: invalid })).statusCode,
        403,
      );
      assert.equal(
        (await app.inject({ ...post, headers: invalid })).statusCode,
        403,
      );
    }
    assert.equal(
      (await app.inject({ ...post, headers: { cookie } })).statusCode,
      403,
    );
    for (const invalid of [
      { name: "  " },
      { name: "x".repeat(81) },
      { memberIds: [] },
      { memberIds: ["bad"] },
      { memberIds: [a.id, a.id.toUpperCase()] },
      { ownerId: "other" },
      { followUpLimit: "1" },
      { followUpLimit: -1 },
      { followUpLimit: 1.5 },
      { followUpLimit: 513 },
    ])
      assert.equal(
        (await app.inject({ ...post, payload: { ...payload, ...invalid } }))
          .statusCode,
        400,
      );
    for (const missing of [randomUUID(), foreign.id])
      assert.equal(
        (
          await app.inject({
            ...post,
            payload: { ...payload, memberIds: [missing] },
          })
        ).statusCode,
        404,
      );
    const created = await app.inject(post);
    assert.equal(created.statusCode, 201);
    assert.equal(created.headers["cache-control"], "no-store");
    const channel = created.json<Channel>();
    assert.equal(channel.followUpLimit, 128);
    assert.equal("ownerId" in channel, false);
    const detail = url + "/" + channel.id;
    const history = detail + "/messages";
    assert.deepEqual((await app.inject({ url, headers: { cookie } })).json(), {
      channels: [channel],
    });
    assert.equal(
      (await app.inject({ url: url + "/invalid/messages", headers }))
        .statusCode,
      400,
    );
    assert.equal(
      (await app.inject({ url: history + "?before=bad", headers })).statusCode,
      400,
    );
    const other = { origin, cookie: "__Host-everything-session=other" };
    for (const [method, path] of [
      ["GET", history],
      ["POST", history],
      ["POST", detail + "/stop"],
      ["DELETE", detail + "?revision=" + channel.revision],
    ] as const) {
      const request = {
        method,
        url: path,
        ...(path === history && method === "POST"
          ? { payload: { text: "no" } }
          : {}),
      };
      assert.equal(
        (await app.inject({ ...request, headers: other })).statusCode,
        404,
      );
      assert.equal(
        (
          await app.inject({
            ...request,
            headers: { ...headers, authorization: "Bearer owner" },
          })
        ).statusCode,
        403,
      );
    }
    const send = { ...post, url: history };
    for (const invalid of [
      { text: "" },
      { text: "  " },
      { text: "x", senderId: a.id },
      { text: "x", agentId: a.id },
      { text: "x", role: "user" },
      { text: "x", revision: "invalid" },
    ])
      assert.equal(
        (await app.inject({ ...send, payload: invalid })).statusCode,
        400,
      );
    assert.equal(
      (await app.inject({ ...send, payload: { text: "Let's plan" } }))
        .statusCode,
      202,
    );
    const read = async () =>
      (await app.inject({ url: history, headers })).json<ChannelSnapshot>();
    let current = await read();
    for (let i = 0; i < 100 && current.messages.length < 2; i++) {
      await delay(10);
      current = await read();
    }
    assert.equal(current.activity.status, "running");
    assert.deepEqual(
      current.messages.map((m) => m.sender?.name ?? "You"),
      ["You", "Avery"],
    );
    assert.doesNotMatch(JSON.stringify(current), /PRIVATE|ownerId|sessionId/);
    await gate.park();
    assert.equal(aborted, true);
    assert.equal(
      (await app.inject({ ...send, payload: { text: "during maintenance" } }))
        .statusCode,
      503,
    );
    gate.unpark();
    assert.equal((await read()).messages.length, 2);
    const changed = await app.inject({
      url: detail,
      headers,
      method: "PUT",
      payload: {
        ...payload,
        name: "New",
        revision: channel.revision,
        followUpLimit: 0,
      },
    });
    assert.equal(changed.statusCode, 200);
    assert.equal(changed.json<Channel>().followUpLimit, 0);
    const stale = await app.inject({
      ...send,
      payload: { text: "Stale tab", revision: channel.revision },
    });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().code, "CHANNEL_CHANGED");
    assert.equal((await read()).messages.length, 2);
    assert.equal(
      (await app.inject({ url: detail + "/stop", headers, method: "POST" }))
        .statusCode,
      204,
    );
    const remove = {
      method: "DELETE" as const,
      headers,
      url: detail + "?revision=" + changed.json<Channel>().revision,
    };
    assert.equal((await app.inject(remove)).statusCode, 204);
    assert.equal((await app.inject({ url: history, headers })).statusCode, 404);
  },
);
