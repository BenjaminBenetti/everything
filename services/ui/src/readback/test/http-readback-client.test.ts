import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { readbackLimits } from "@everything/conversation-contracts/readback";
import { createAuthenticatedTransport } from "../../http/adapter/authenticated-transport.js";
import { HttpReadbackClient } from "../adapter/http-readback-client.js";

const signal = new AbortController().signal;
const message = {
  agentId: "teammate",
  messageId: "publication",
  revision: "selection",
  part: 0,
};

test("settings and catalog stay same-origin and only explicit audio actions return bytes", async () => {
  const paths: string[] = [];
  const api = new HttpReadbackClient(
    createAuthenticatedTransport(async (path, options) => {
      paths.push(String(path));
      assert.equal(options?.redirect, "error");
      assert.equal(options?.credentials, "same-origin");
      assert.equal(options?.cache, "no-store");
      const headers = new Headers(options?.headers);
      assert.equal(headers.has("authorization"), false);
      if (options?.method === "PUT") {
        assert.deepEqual(JSON.parse(String(options.body)), {
          revision: null,
          voice: { provider: "xai", voiceId: "sample", rewriteActions: false },
        });
        return new Response(null, { status: 204 });
      }
      if (!options?.method) return Response.json({ settings: [], voices: [] });
      assert.equal(headers.get("accept"), "audio/mpeg");
      assert.equal(headers.get("content-type"), "application/json");
      const body = JSON.parse(String(options.body));
      if (String(path).endsWith("preview"))
        assert.deepEqual(body, { provider: "xai", voiceId: "sample" });
      else assert.deepEqual(body, message);
      return new Response(Uint8Array.of(1, 2, 3), {
        headers: { "content-type": "audio/mpeg", "x-readback-parts": "3" },
      });
    }),
  );
  assert.deepEqual(await api.settings(signal), []);
  assert.deepEqual(await api.voices("xai", signal), []);
  await api.save("teammate", null, {
    provider: "xai",
    voiceId: "sample",
    rewriteActions: false,
  });
  assert.deepEqual(paths, [
    "/v1/readback/settings",
    "/v1/readback/voices/xai",
    "/v1/readback/settings/teammate",
  ]);
  assert.equal(
    (await api.audio({ provider: "xai", voiceId: "sample" }, signal))?.parts,
    1,
  );
  assert.deepEqual(await api.audio(message, signal), {
    bytes: Uint8Array.of(1, 2, 3).buffer,
    parts: 3,
  });
  assert.deepEqual(paths.slice(3), [
    "/v1/readback/preview",
    "/v1/readback/messages",
  ]);
});

test("silently skip a 204, bound bytes and parts and suppress raw errors", async () => {
  const client = (response: Response) =>
    new HttpReadbackClient(createAuthenticatedTransport(async () => response));
  assert.equal(
    await client(new Response(null, { status: 204 })).audio(message, signal),
    null,
  );
  const headers = { "content-type": "audio/mpeg", "x-readback-parts": "1" };
  for (const response of [
    new Response("body"),
    new Response(null, { headers }),
    new Response(new Uint8Array(readbackLimits.audioBytes + 1), { headers }),
    new Response("body", {
      headers: { ...headers, "x-readback-parts": "999" },
    }),
    new Response("body", { headers: { ...headers, "x-readback-parts": "0" } }),
    new Response("body", {
      headers: { ...headers, "x-readback-parts": "1e1" },
    }),
    new Response("body", { headers: { ...headers, "content-length": "10" } }),
  ])
    await assert.rejects(client(response).audio(message, signal));
  await assert.rejects(
    client(
      Response.json(
        { message: "PRIVATE", code: "READBACK_ACCESS" },
        { status: 403 },
      ),
    ).audio(message, signal),
    { code: "READBACK_ACCESS" },
  );
});

test("cancelling before dispatch makes no request and cancelling a hanging download releases the reader", async () => {
  let calls = 0;
  let cancelled = false;
  const client = new HttpReadbackClient(
    createAuthenticatedTransport(async () => {
      calls++;
      const stream = new ReadableStream({
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, {
        headers: { "content-type": "audio/mpeg", "x-readback-parts": "1" },
      });
    }),
  );
  const stopped = new AbortController();
  stopped.abort();
  await assert.rejects(client.audio(message, stopped.signal), {
    name: "AbortError",
  });
  assert.equal(calls, 0);
  const playing = new AbortController();
  const result = client.audio(message, playing.signal);
  await settle();
  playing.abort();
  await assert.rejects(result, { name: "AbortError" });
  assert.equal(calls, 1);
  assert.ok(cancelled);
});

test("listening uses only same-origin cookie requests, a pinned scope and an independent per-activation ID", async () => {
  const paths: string[] = [];
  const id = "12345678-1234-4321-8123-123456789abc";
  const target = {
    channelId: "channel",
    revision: "room",
    voices: [{ agentId: "a", revision: "r" }],
  };
  const api = new HttpReadbackClient(
    createAuthenticatedTransport(async (path, options) => {
      assert.equal(options?.credentials, "same-origin");
      assert.equal(options?.signal, signal);
      assert.equal(new Headers(options.headers).has("authorization"), false);
      paths.push(options.method + " " + String(path));
      if (options.method === "POST") {
        assert.deepEqual(JSON.parse(String(options.body)), target);
        return Response.json({ id }, { status: 201 });
      }
      assert.equal(options.body, undefined);
      if (options.method === "DELETE") assert.equal(options.keepalive, true);
      return new Response(null, { status: 204 });
    }),
  );
  assert.equal(await api.reserve(target, signal), id);
  await api.renew(id, signal);
  await api.revoke(id, signal);
  assert.deepEqual(paths, [
    "POST /v1/readback/listening",
    "PUT /v1/readback/listening/" + id,
    "DELETE /v1/readback/listening/" + id,
  ]);
});
