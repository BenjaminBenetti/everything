import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import {
  readbackLimits,
  type ReadbackProvider,
} from "@everything/conversation-contracts/readback";
import type { ProviderAccess } from "../../provider/interface/provider-access.js";
import { HttpGrokSpeech } from "../adapter/http-grok-speech.js";
import {
  ReadbackChangedError,
  ReadbackLimitError,
} from "../error/readback-errors.js";
import { validMp3 } from "../model/mp3.js";
import { silence } from "./audio-fixture.js";
import { barrier } from "./listening-fixture.js";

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
const refusal = (status: number, after?: string) =>
  new Response("PRIVATE", {
    status,
    headers: after ? { "retry-after": after } : {},
  });
const selection = { provider: "grok" as const, voiceId: voice.voice_id };

/** Let fetch and stream promises settle on either side of a simulated wait. */
function retryClock(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  return async (ms: number) => {
    await setImmediate();
    t.mock.timers.tick(ms);
    await setImmediate();
  };
}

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

/** Record dispatches separately from credential access and return one synthetic outcome per call. */
function scripted(...outcomes: (Response | Error)[]) {
  const calls: string[] = [];
  const requests: RequestInit[] = [];
  const speech = new HttpGrokSpeech(
    connections(calls),
    async (_input, init = {}) => {
      requests.push(init);
      const outcome = outcomes.shift();
      assert.ok(outcome, "Unexpected provider request");
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  );
  return { speech, calls, requests };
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

// ===========================================
// Automatic retries
// ===========================================

test("a reply retries 1s then 3s after failure with the same credential, voice, text and deadline", async (t) => {
  const advance = retryClock(t);
  const calls: string[] = [];
  const posts: number[] = [];
  const bodies: unknown[] = [];
  const deadlines = new Set<AbortSignal>();
  const events: string[] = [];
  const speech = new HttpGrokSpeech(connections(calls), async (input, init) => {
    assert.equal(init?.redirect, "error");
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bearer fixture-token",
    );
    assert.ok(init?.signal);
    deadlines.add(init.signal);
    events.push(init.method!);
    if (init.method === "GET") return listing();
    assert.equal(input, "https://api.x.ai/v1/tts");
    posts.push(Date.now());
    bodies.push(init.body);
    if (posts.length === 3) return audio();
    t.mock.timers.tick(100);
    return posts.length === 1 ? refusal(429, "1") : refusal(503, "3");
  });
  const reading = speech.speak(
    "owner",
    selection,
    "Saved [pause] reply",
    signal,
    async () => {
      events.push("verify");
    },
  );
  await advance(999);
  assert.deepEqual(posts, [0]);
  await advance(1);
  assert.deepEqual(posts, [0, 1100]);
  await advance(2999);
  assert.equal(posts.length, 2);
  await advance(1);
  assert.deepEqual(await reading, { voiceName: "Sample", audio: silence() });
  assert.deepEqual(posts, [0, 1100, 4200]);
  assert.deepEqual(events, [
    "GET",
    "verify",
    "POST",
    "verify",
    "POST",
    "verify",
    "POST",
  ]);
  assert.deepEqual(calls, ["owner/grok"]);
  assert.equal(deadlines.size, 1);
  assert.equal(new Set(bodies).size, 1);
  assert.deepEqual(JSON.parse(String(bodies[0])), {
    text: "Saved [pause] reply",
    language: "auto",
    voice_id: voice.voice_id,
  });
});

test("a preview recovers on the second attempt after a network failure, timeout, interrupted stream or short body", async (t) => {
  const advance = retryClock(t);
  const interrupted = new ReadableStream({
    start(controller) {
      controller.enqueue(Uint8Array.of(1));
    },
    pull(controller) {
      controller.error(new Error("PRIVATE"));
    },
  });
  for (const failure of [
    new TypeError("fetch failed"),
    new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }),
    new DOMException("PRIVATE", "TimeoutError"),
    new Response(interrupted, { headers: { "content-type": "audio/mpeg" } }),
    new Response(Uint8Array.of(1), {
      headers: { "content-type": "audio/mpeg", "content-length": "2" },
    }),
  ]) {
    const { speech, calls, requests } = scripted(listing(), failure, audio());
    const preview = speech.speak(
      "owner",
      { ...selection, provider: "xai" },
      undefined,
      signal,
    );
    await advance(1000);
    assert.deepEqual(await preview, { voiceName: "Sample", audio: silence() });
    assert.deepEqual(calls, ["owner/xai"]);
    assert.deepEqual(
      requests.map((r) => r.method),
      ["GET", "POST", "POST"],
    );
    for (const request of requests)
      assert.equal(
        new Headers(request.headers).get("authorization"),
        "Bearer fixture-key",
      );
    assert.equal(requests[1]?.body, requests[2]?.body);
    assert.match(String(requests[1]?.body), /Hi! This is how/);
  }
});

test("catalog and synthesis failures consume one shared budget and leave the last provider limit intact", async (t) => {
  const advance = retryClock(t);
  const { speech, requests } = scripted(
    refusal(408),
    listing(),
    refusal(502),
    refusal(429),
  );
  const failed = assert.rejects(
    speech.speak("owner", selection, "Saved", signal),
    new ReadbackLimitError(),
  );
  await advance(1000);
  assert.deepEqual(
    requests.map((r) => r.method),
    ["GET", "GET", "POST"],
  );
  await advance(3000);
  await failed;
  assert.deepEqual(
    requests.map((r) => r.method),
    ["GET", "GET", "POST", "POST"],
  );
});

test("three failed POSTs surface only the original notice and cancel every error body without reading it", async (t) => {
  const advance = retryClock(t);
  let posts = 0;
  let reads = 0;
  let cancelled = 0;
  const speech = new HttpGrokSpeech(connections([]), async (_input, init) => {
    if (init?.method === "GET") return listing();
    posts++;
    const body = new ReadableStream(
      {
        pull() {
          reads++;
        },
        cancel() {
          cancelled++;
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, { status: 503 });
  });
  const failed = assert.rejects(
    speech.speak("owner", selection, "Saved", signal),
    {
      status: 502,
      code: "READBACK_UNAVAILABLE",
      message: "Grok couldn’t provide speech. Try again later.",
    },
  );
  await advance(1000);
  await advance(3000);
  await failed;
  await advance(10_000);
  assert.deepEqual(
    { posts, reads, cancelled },
    { posts: 3, reads: 0, cancelled: 3 },
  );
});

test("standalone voice lookup honors Retry-After dates within the scheduled waits", async (t) => {
  const advance = retryClock(t);
  const ready = scripted(refusal(429, new Date(1000).toUTCString()), listing());
  const voices = ready.speech.voices("owner", "xai", signal);
  await advance(1000);
  assert.equal((await voices)[0]?.id, voice.voice_id);
  assert.equal(ready.requests.length, 2);

  const busy = scripted(
    refusal(500),
    refusal(503, new Date(Date.now() + 5000).toUTCString()),
  );
  const failed = assert.rejects(busy.speech.voices("owner", "xai", signal), {
    code: "READBACK_UNAVAILABLE",
  });
  await advance(1000);
  await failed;
  assert.equal(busy.requests.length, 2);
});

// ===========================================
// Permanent failures and validation
// ===========================================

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
    const { speech, requests } = scripted(response);
    await assert.rejects(speech.voices("owner", "grok", signal), {
      code: "READBACK_UNAVAILABLE",
    });
    assert.equal(requests.length, 1);
  }
  const { speech, requests } = scripted(listing());
  for (const text of [" ", "x".repeat(readbackLimits.partLength + 1)])
    await assert.rejects(speech.speak("owner", selection, text, signal), {
      code: "READBACK_TEXT",
    });
  await assert.rejects(
    speech.speak("owner", { ...selection, voiceId: "../bad" }, "Saved", signal),
    { code: "READBACK_VOICE_UNAVAILABLE" },
  );
  assert.equal(requests.length, 0);
  await assert.rejects(
    speech.speak(
      "owner",
      { ...selection, voiceId: "missing" },
      "Saved",
      signal,
    ),
    { code: "READBACK_VOICE_UNAVAILABLE" },
  );
  assert.equal(requests.length, 1);
});

test("no fallback or retry after missing access, permanent refusal, a longer Retry-After or an unknown exception", async () => {
  for (const provider of ["grok", "xai"] as const) {
    for (const [status, code, after] of [
      [401, "READBACK_CONNECTION"],
      [402, "READBACK_ACCESS"],
      [403, "READBACK_ACCESS"],
      [429, "READBACK_LIMIT", "2"],
      [400, "READBACK_VOICE_UNAVAILABLE"],
      [404, "READBACK_VOICE_UNAVAILABLE"],
      [422, "READBACK_VOICE_UNAVAILABLE"],
      [307, "READBACK_UNAVAILABLE"],
      [501, "READBACK_UNAVAILABLE"],
      [503, "READBACK_UNAVAILABLE", "60"],
      [505, "READBACK_UNAVAILABLE"],
      [0, "READBACK_UNAVAILABLE"],
    ] as const) {
      const failure = status ? refusal(status, after) : new Error("PRIVATE");
      if (failure instanceof Response)
        failure.headers.set("location", "https://untrusted.test");
      const { speech, calls, requests } = scripted(listing(), failure);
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
      assert.deepEqual(
        requests.map((r) => r.method),
        ["GET", "POST"],
      );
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

test("redirects, untrusted connections and local errors disguised as fetch failures are terminal", async () => {
  for (const error of [
    new TypeError("fetch failed", { cause: new Error("unexpected redirect") }),
    new TypeError("fetch failed", { cause: { code: "CERT_HAS_EXPIRED" } }),
    new TypeError("PRIVATE"),
    new DOMException("PRIVATE", "AbortError"),
  ]) {
    const { speech, requests } = scripted(error);
    await assert.rejects(speech.voices("owner", "grok", signal), {
      code: "READBACK_UNAVAILABLE",
    });
    assert.equal(requests.length, 1);
  }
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
    Object.defineProperty(new Response(null, { status: 503 }), "redirected", {
      value: true,
    }),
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
    const { speech, requests } = scripted(listing(), response);
    await assert.rejects(speech.speak("owner", selection, undefined, signal), {
      code: "READBACK_UNAVAILABLE",
    });
    assert.equal(requests.length, 2);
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

// ===========================================
// Cancellation and admission
// ===========================================

test("a failed pre-send check cannot be retried, even if it looks like a transport error", async (t) => {
  const advance = retryClock(t);
  for (const [failure, code] of [
    [new ReadbackChangedError(), "READBACK_CHANGED"],
    [new ReadbackLimitError(), "READBACK_LIMIT"],
    [new TypeError("fetch failed"), "READBACK_UNAVAILABLE"],
  ] as const) {
    let checks = 0;
    const { speech, requests } = scripted(listing(), refusal(503));
    const reading = speech.speak(
      "owner",
      selection,
      "Saved",
      signal,
      async () => {
        if (++checks > 1) throw failure;
      },
    );
    const rejected = assert.rejects(reading, { code });
    await advance(1000);
    await rejected;
    assert.equal(checks, 2);
    assert.equal(requests.length, 2);
  }
});

test("stop interrupts backoff and audio reads while drain waits for a slow publication check", async (t) => {
  const advance = retryClock(t);
  for (const stage of ["backoff", "check", "audio"]) {
    const controller = new AbortController();
    const gate = barrier();
    let checks = 0;
    let cancelled = false;
    const body = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    const { speech, requests } = scripted(
      listing(),
      refusal(503),
      new Response(body, { headers: { "content-type": "audio/mpeg" } }),
    );
    const reading = speech.speak(
      "owner",
      selection,
      "Saved",
      controller.signal,
      async () => {
        if (++checks > 1 && stage === "check") await gate.promise;
      },
    );
    const rejected = assert.rejects(reading, { code: "READBACK_UNAVAILABLE" });
    await advance(stage === "backoff" ? 999 : 1000);
    controller.abort();
    await rejected;
    let drained = false;
    const drain = speech.drain().then(() => {
      drained = true;
    });
    await setImmediate();
    assert.equal(drained, stage !== "check");
    gate.resolve();
    await drain;
    await advance(5000);
    assert.equal(cancelled, stage === "audio");
    assert.equal(checks, stage === "backoff" ? 1 : 2);
    assert.equal(requests.length, stage === "audio" ? 3 : 2);
  }
});

test("catalog backoff holds admission and ends on the original provider deadline", async (t) => {
  const advance = retryClock(t);
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 45_000);
    return deadline.signal;
  });
  let gets = 0;
  const speech = new HttpGrokSpeech(connections([]), async () => {
    gets++;
    return new Response(null, { status: 500 });
  });
  const pending = Array.from({ length: 12 }, () =>
    assert.rejects(speech.voices("owner", "grok", signal), {
      code: "READBACK_UNAVAILABLE",
    }),
  );
  await advance(1000);
  await assert.rejects(speech.voices("owner", "grok", signal), {
    code: "READBACK_LIMIT",
  });
  deadline.abort();
  await Promise.all(pending);
  await speech.drain();
  await advance(3000);
  assert.equal(timeout.mock.callCount(), 12);
  assert.equal(gets, 24);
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
