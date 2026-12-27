import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  readbackLimits,
  type ReadbackProvider,
} from "@everything/conversation-contracts/readback";
import type { ProviderAccess } from "../../provider/interface/provider-access.js";
import { HttpGrokSpeech } from "../adapter/http-grok-speech.js";
import { validMp3 } from "../model/mp3.js";
import { silence } from "./audio-fixture.js";

const signal = new AbortController().signal;
const voice = {
  voice_id: "custom:us.17-a_B",
  name: "Sample",
  language: "en-US",
  internal: "PRIVATE",
};
const listing = () =>
  Response.json({
    voices: [
      voice,
      { voice_id: "two", name: "Two", language: null },
      { voice_id: "three", name: "Three" },
    ],
  });
const audio = () =>
  new Response(new Uint8Array(silence()), {
    headers: { "content-type": "audio/mpeg" },
  });
const selection = { provider: "grok" as const, voiceId: voice.voice_id };

/** Supply both forms so a credential mix-up or caller-controlled target is observable. */
function connections(calls: string[]): ProviderAccess {
  return {
    async access(ownerId, provider) {
      calls.push(ownerId + "/" + provider);
      return {
        credential: { apiKey: "fixture-key", accessToken: "fixture-token" },
        baseUrl: "https://untrusted.test",
        model: "unrelated",
      };
    },
  };
}

for (const provider of ["grok", "xai"] as const) {
  test(
    provider +
      " uses only its own bearer on the existing host, projects voices and sends no model",
    async () => {
      const calls: string[] = [];
      const posts: unknown[] = [];
      const speech = new HttpGrokSpeech(
        connections(calls),
        async (input, init) => {
          const headers = new Headers(init?.headers);
          assert.equal(
            headers.get("authorization"),
            provider === "grok" ? "Bearer fixture-token" : "Bearer fixture-key",
          );
          assert.equal(init?.redirect, "error");
          assert.ok(init?.signal);
          if (init?.method === "GET") {
            assert.equal(input, "https://api.x.ai/v1/tts/voices");
            assert.equal(init.body, undefined);
            return listing();
          }
          assert.equal(init?.method, "POST");
          assert.equal(input, "https://api.x.ai/v1/tts");
          assert.equal(headers.get("content-type"), "application/json");
          posts.push(JSON.parse(String(init?.body)));
          return audio();
        },
      );
      assert.deepEqual(await speech.voices("owner", provider, signal), [
        { id: voice.voice_id, name: "Sample", language: "en-US" },
        { id: "two", name: "Two", language: null },
        { id: "three", name: "Three", language: null },
      ]);
      assert.deepEqual(posts, []);
      for (const text of [undefined, "Saved reply"]) {
        const result = await speech.speak(
          "owner",
          { provider, voiceId: voice.voice_id },
          text,
          signal,
        );
        assert.deepEqual(result, { voiceName: "Sample", audio: silence() });
      }
      assert.deepEqual(posts, [
        {
          voice_id: voice.voice_id,
          text: "Hi! This is how your teammate’s replies will sound.",
          language: "auto",
        },
        { voice_id: voice.voice_id, text: "Saved reply", language: "auto" },
      ]);
      assert.deepEqual(calls, Array(3).fill("owner/" + provider));
    },
  );
}

test("catalog size, IDs, display fields and UTF-8 are checked before speech", async () => {
  const invalid = [
    {},
    { voices: {} },
    { voices: [voice, voice] },
    { voices: [null] },
    { voices: Array(501).fill(voice) },
    ...[
      { voice_id: "" },
      { voice_id: "../bad" },
      { voice_id: "x".repeat(129) },
      { voice_id: 0 },
      { language: 42 },
      { language: "x".repeat(65) },
      { name: "PRIVATE\n" },
      { name: null },
    ].map((fields) => ({ voices: [{ ...voice, ...fields }] })),
  ];
  for (const response of [
    ...invalid.map((value) => Response.json(value)),
    Response.json({ voices: [], junk: "x".repeat(256 * 1024) }),
    new Response(Uint8Array.of(0xff), {
      headers: { "content-type": "application/json" },
    }),
    new Response("{}"),
  ]) {
    const speech = new HttpGrokSpeech(connections([]), async () => response);
    await assert.rejects(speech.voices("owner", "grok", signal), {
      code: "READBACK_UNAVAILABLE",
    });
  }
  let requests = 0;
  const speech = new HttpGrokSpeech(connections([]), async () => {
    requests++;
    return listing();
  });
  await assert.rejects(
    speech.speak(
      "owner",
      { ...selection, voiceId: "missing" },
      "Saved",
      signal,
    ),
    { code: "READBACK_VOICE_UNAVAILABLE" },
  );
  assert.equal(requests, 1);
});

test("no other connection, fallback key or retry after missing access, refusal or a failed response", async () => {
  for (const provider of ["grok", "xai"] as const) {
    for (const [status, code] of [
      [401, "READBACK_CONNECTION"],
      [402, "READBACK_ACCESS"],
      [403, "READBACK_ACCESS"],
      [429, "READBACK_LIMIT"],
      [400, "READBACK_VOICE_UNAVAILABLE"],
      [422, "READBACK_VOICE_UNAVAILABLE"],
      [307, "READBACK_UNAVAILABLE"],
      [503, "READBACK_UNAVAILABLE"],
      [0, "READBACK_UNAVAILABLE"],
    ] as const) {
      const calls: string[] = [];
      let sent = 0;
      const speech = new HttpGrokSpeech(
        connections(calls),
        async (_input, init) => {
          if (init?.method === "GET") return listing();
          sent++;
          if (!status) throw new Error("PRIVATE");
          return new Response("PRIVATE", {
            status,
            headers: { location: "https://untrusted.test" },
          });
        },
      );
      await assert.rejects(
        speech.speak("owner", { ...selection, provider }, "Saved", signal),
        (error: Error & { code: string }) => {
          assert.equal(error.code, code);
          assert.doesNotMatch(
            String(error) + JSON.stringify(error),
            /PRIVATE|fixture-|Saved/,
          );
          return true;
        },
      );
      assert.equal(sent, 1);
      assert.deepEqual(calls, ["owner/" + provider]);
    }
  }
  const never = async (): Promise<Response> => assert.fail("No provider call");
  for (const access of [
    async () => {
      throw new Error("PRIVATE");
    },
    async () => ({
      credential: { apiKey: "unrelated" },
      model: null,
      baseUrl: null,
    }),
  ]) {
    const speech = new HttpGrokSpeech({ access }, never);
    await assert.rejects(speech.voices("owner", "grok", signal), {
      code: "READBACK_CONNECTION",
    });
  }
  await assert.rejects(
    new HttpGrokSpeech(connections([]), never).voices(
      "owner",
      "other" as ReadbackProvider,
      signal,
    ),
    { code: "READBACK_CONNECTION" },
  );
});

test("verify Layer III framing and duration, refusing misleading content types, lengths and oversized streams", async () => {
  assert.ok(
    validMp3(
      Buffer.concat([
        Buffer.from([73, 68, 51, 4, 0, 0, 0, 0, 0, 0]),
        silence(),
      ]),
      10,
    ),
  );
  assert.ok(!validMp3(silence(100), 1));
  assert.ok(!validMp3(silence().subarray(0, -2), 10));
  assert.ok(!validMp3(Buffer.from("ID3 not audio"), 10));
  const bad = [
    new Response("not audio", { headers: { "content-type": "audio/mpeg" } }),
    new Response(new Uint8Array(silence()), {
      headers: { "content-type": "text/html" },
    }),
    new Response(new Uint8Array(silence()), {
      headers: { "content-type": "audio/mpeg", "content-length": "5" },
    }),
    new Response(new Uint8Array(silence()), {
      headers: {
        "content-type": "audio/mpeg",
        "content-length": String(readbackLimits.audioBytes + 1),
      },
    }),
    new Response(new Uint8Array(readbackLimits.previewBytes + 1), {
      headers: { "content-type": "audio/mpeg" },
    }),
  ];
  for (const response of bad) {
    const speech = new HttpGrokSpeech(connections([]), async (_input, init) =>
      init?.method === "GET" ? listing() : response,
    );
    await assert.rejects(speech.speak("owner", selection, undefined, signal), {
      code: "READBACK_UNAVAILABLE",
    });
  }
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(readbackLimits.audioBytes));
      controller.enqueue(Uint8Array.of(1));
    },
    cancel() {
      cancelled = true;
    },
  });
  const speech = new HttpGrokSpeech(connections([]), async (_input, init) =>
    init?.method === "GET"
      ? listing()
      : new Response(body, { headers: { "content-type": "audio/mpeg" } }),
  );
  await assert.rejects(speech.speak("owner", selection, "Saved", signal), {
    code: "READBACK_UNAVAILABLE",
  });
  assert.ok(cancelled);
});

test("the deadline includes waiting for provider access and late resolution never starts a request", async () => {
  let resolve!: (value: Awaited<ReturnType<ProviderAccess["access"]>>) => void;
  const pending = new Promise<Awaited<ReturnType<ProviderAccess["access"]>>>(
    (done) => {
      resolve = done;
    },
  );
  let calls = 0;
  const speech = new HttpGrokSpeech(
    { access: () => pending },
    async () => {
      calls++;
      return listing();
    },
    10,
  );
  await Promise.all([
    assert.rejects(speech.speak("owner", selection, "Saved", signal), {
      code: "READBACK_UNAVAILABLE",
    }),
    delay(20),
  ]);
  let drained = false;
  const drain = speech.drain().then(() => {
    drained = true;
  });
  await delay(0);
  assert.equal(drained, false);
  resolve({
    credential: { accessToken: "fixture" },
    baseUrl: null,
    model: null,
  });
  await drain;
  assert.ok(drained);
  assert.equal(calls, 0);
});

test("client cancellation and an overall deadline stop a hanging body before synthesis", async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    let cancelled = false;
    let posts = 0;
    const speech = new HttpGrokSpeech(
      connections([]),
      async (_input, init) => {
        if (init?.method === "POST") posts++;
        return new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      },
      cancel ? 500 : 15,
    );
    const result = speech.speak("owner", selection, "Saved", controller.signal);
    await delay(1);
    if (cancel) controller.abort();
    await Promise.all([
      assert.rejects(result, { code: "READBACK_UNAVAILABLE" }),
      delay(30),
    ]);
    assert.equal(cancelled, true);
    assert.equal(posts, 0);
  }
});
