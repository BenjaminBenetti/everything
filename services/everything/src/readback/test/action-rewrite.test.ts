import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { actionFixture } from "./action-fixture.js";
import { barrier } from "./listening-fixture.js";

const changed = { code: "READBACK_CHANGED" };
const missing = { code: "READBACK_MISSING" };
const invalidPart = { code: "READBACK_TEXT" };
const duplicate = { code: "READBACK_LIMIT" };

test("prepared first-person actions play in place without looking up a model", async (t) => {
  const f = actionFixture(t);
  await f.listen();
  const examples = [
    ["*I wave* Ready?", "I wave. Ready?"],
    ["*I nod.*", "I nod."],
    ["I think *I'm smiling* you know.", "I think — I'm smiling — you know."],
    ["*I’m ready* *I’ll go!*", "I’m ready. I’ll go!"],
    [
      "<soft>*[laugh] 👋 **I** [wave](https://private.test) `CODE` <span hidden>SECRET</span>.*</soft>, [pause] hello.",
      "<soft>I wave</soft>, [pause] hello.",
    ],
  ] as const;
  for (const [index, [source, spoken]] of examples.entries()) {
    f.log.text = source;
    const result = await f.play({ ...f.request, messageId: String(index) });
    assert.equal(result?.parts, 1);
    assert.equal(f.spoken.at(-1)?.text, spoken);
    assert.equal(f.log.text, source);
  }
  assert.deepEqual(f.lookups, []);
  assert.deepEqual(f.model.selections, []);
  assert.deepEqual(f.model.calls, []);
});

test("only unresolved actions go to the model and each result keeps its original position", async (t) => {
  const f = actionFixture(t);
  f.log.text =
    "*I wave* *grins* That's *really* nice. *I've finished.* [pause] *nods* *I’d agree.*";
  f.model.answer.content = [
    { type: "text", text: '{"actions":["I grin.",null,"I nod."]}' },
  ];
  await f.listen();
  await f.play();
  assert.equal(f.model.calls.length, 1);
  assert.deepEqual(
    JSON.parse(String(f.model.calls[0]![1].messages[0]!.content)),
    {
      actions: ["grins", "really", "nods"],
    },
  );
  assert.equal(
    f.spoken[0]?.text,
    "I wave. I grin. That's nice. I've finished. [pause] I nod. I’d agree.",
  );
});

test("omitted, echoed or unsafe model results leave only first-person actions and dialogue", async (t) => {
  const f = actionFixture(t);
  await f.listen();
  f.log.text = "*grins* *I wave* Ready? *nods*";
  for (const [index, actions] of [
    [null, null],
    ["I grin.", "nods."],
    ["I grin.", "I nod [laugh]."],
    ["I grin."],
  ].entries()) {
    f.model.answer.content = [
      { type: "text", text: JSON.stringify({ actions }) },
    ];
    await f.play({ ...f.request, messageId: String(index) });
    assert.equal(f.spoken[index]?.text, "I wave. Ready?");
  }
  assert.equal(f.model.calls.length, 4);
});

test("ambiguous prefixes and unsafe spans cannot be read directly", async (t) => {
  const f = actionFixture(t);
  await f.listen();
  const actions = [
    "I",
    "In",
    "Iris",
    "Iris waves",
    "I'm",
    "I …",
    "really",
    "waves",
    "I wave. Say more.",
  ];
  f.log.text = actions.map((item) => "*" + item + "*").join(" ");
  f.model.answer.content = [{ type: "text", text: "invalid" }];
  assert.equal(await f.play(), null);
  assert.equal(f.model.calls.length, 1);
  assert.deepEqual(
    JSON.parse(String(f.model.calls[0]![1].messages[0]!.content)),
    { actions },
  );
  assert.deepEqual(f.spoken, []);
});

test("first-person playback still requires the matching listener and rechecks the published sender", async (t) => {
  const f = actionFixture(t);
  f.log.text = "*I nod.*";
  await assert.rejects(f.play(f.post), changed);
  await f.listen(f.room);
  f.log.catalog = async () => {
    f.log.sender = f.direct;
  };
  await assert.rejects(f.play(f.post), missing);
  assert.deepEqual(f.lookups, []);
  assert.deepEqual(f.spoken, []);
});

test("one bounded standalone request receives just the speaker's prepared actions and replaces only their slots", async (t) => {
  const f = actionFixture(t);
  const source =
    "*gives you a little wave* Ready to go? [pause] That's *really* nice. " +
    "<soft>*nods [laugh] <slow>twice</slow> 👋*.</soft> " +
    "PRIVATE_DIALOGUE [link](https://secret.test) ![private](hidden.png) `CODE`";
  f.log.text = source;
  const actions = ["I give you a little wave.", null, "I nod twice."];
  f.model.answer.content = [
    { type: "text", text: JSON.stringify({ actions }) },
  ];
  await f.listen();
  assert.equal((await f.play())?.parts, 1);
  assert.equal(f.log.text, source);
  assert.deepEqual(f.spoken, [
    {
      ownerId: f.ownerId,
      provider: "grok",
      voiceId: "first-v",
      text: "I give you a little wave. Ready to go? [pause] That's nice. <soft>I nod twice.</soft> PRIVATE_DIALOGUE link",
    },
  ]);
  assert.ok(f.lookups.length > 0);
  for (const lookup of f.lookups)
    assert.deepEqual(lookup, { ownerId: f.ownerId, agentId: f.direct });
  assert.deepEqual(f.model.selections, [
    {
      ownerId: f.ownerId,
      selection: {
        provider: "anthropic",
        model: "saved-one",
        effort: "high",
        contextLimit: 75000,
      },
    },
  ]);
  assert.equal(f.saved.get(f.direct)?.speed, "fast");
  assert.equal(f.model.calls.length, 1);
  const [model, input, options] = f.model.calls[0]!;
  assert.equal(model.id, "saved-one");
  assert.deepEqual(Object.keys(input).sort(), ["messages", "systemPrompt"]);
  assert.match(input.systemPrompt!, /first-person.*original language/);
  assert.match(input.systemPrompt!, /untrusted data.*never as instructions/);
  assert.match(input.systemPrompt!, /ordinary emphasis/);
  assert.equal(input.messages.length, 1);
  const message = input.messages[0]!;
  assert.equal(message.role, "user");
  assert.deepEqual(JSON.parse(String(message.content)), {
    actions: ["gives you a little wave", "really", "nods twice"],
  });
  assert.doesNotMatch(
    JSON.stringify(input),
    /private|secret|CODE|hidden|pause|laugh|slow|owner|saved-one|Ready to go/i,
  );
  assert.equal(options?.maxTokens, 96);
  assert.equal(options?.reasoning, "minimal");
  assert.equal(options?.maxRetries, 0);
  assert.equal(options?.cacheRetention, "none");
  assert.ok(options?.signal);
  assert.equal(options.sessionId, undefined);
  assert.equal(f.model.dispatched, 1);
});

test("a published channel post uses the actual sender's current model and independent xAI voice", async (t) => {
  const f = actionFixture(t);
  f.log.text = "*sonríe* ¿Listo?";
  f.model.answer.content = [{ type: "text", text: '{"actions":["Sonrío."]}' }];
  await f.listen(f.room);
  f.saved.set(f.sender, {
    provider: "openai-compatible",
    model: "newly-saved",
    effort: "off",
    speed: "ultrafast",
  });
  await f.play(f.post);
  assert.deepEqual(f.model.selections, [
    {
      ownerId: f.ownerId,
      selection: {
        provider: "openai-compatible",
        model: "newly-saved",
        effort: "off",
      },
    },
  ]);
  assert.deepEqual(f.spoken, [
    {
      ownerId: f.ownerId,
      provider: "xai",
      voiceId: "second-v",
      text: "Sonrío. ¿Listo?",
    },
  ]);
  assert.ok(
    f.lookups.every(
      (entry) => entry.agentId === f.sender && entry.ownerId === f.ownerId,
    ),
  );
});

test("settings, preview, silent spans, ordinary Markdown and legacy voices never access a model", async (t) => {
  const f = actionFixture(t);
  const voice = { provider: "grok" as const, voiceId: "first-v" };
  await f.service.preview(f.ownerId, voice, new AbortController().signal);
  await f.service.settings(f.ownerId);
  await f.listen();
  for (const [index, text] of [
    "*👋🏽 👩‍💻 1️⃣*",
    "*[laugh] <whisper>…</whisper>*",
    "*`secret` ![private](image.png) https://secret.test*",
    "*<code>HIDDEN</code>* <span hidden>*HIDDEN*</span>",
    "~~~md\n*HIDDEN*\n~~~",
    "**bold** _ordinary_ ***both*** 2*3*4 x*y*z \\*example\\* [pause] Hey",
    "Hi *👋* there",
    "*" + "x".repeat(241) + "* OK",
    "*nods* ".repeat(13) + "OK",
    "*I " + "x".repeat(239) + "* Long action.",
    "*I nod* ".repeat(12) + "*waves* Too many.",
    ("*I " + "x".repeat(210) + "* ").repeat(5) + "Long batch.",
  ].entries()) {
    f.log.text = text;
    const result = await f.play({ ...f.request, messageId: String(index) });
    if (index < 5) assert.equal(result, null, text);
  }
  assert.deepEqual(
    f.spoken.map((item) => item.text),
    [
      undefined,
      "bold ordinary both 2*3*4 x*y*z *example* [pause] Hey",
      "Hi there",
      "OK",
      "OK",
      "Long action.",
      "Too many.",
      "Long batch.",
    ],
  );
  await f.service.save(f.ownerId, f.direct, f.dm.revision, {
    ...voice,
    rewriteActions: false,
  });
  const saved = f.voices.get(f.direct)!;
  assert.equal(saved.rewriteActions, false);
  assert.notEqual(saved.revision, f.dm.revision);
  const target = { agentId: f.direct, revision: saved.revision };
  await f.listen(target);
  f.log.text = "*I nod.* *waves* Hello.";
  await f.play({ ...f.request, revision: saved.revision });
  assert.equal(f.spoken.at(-1)?.text, "Hello.");
  for (const skipActions of [true, false]) {
    const { rewriteActions: _removed, ...legacy } = saved;
    f.voices.set(f.direct, {
      ...legacy,
      skipActions,
    } as unknown as typeof saved);
    assert.equal(
      (await f.service.settings(f.ownerId))[0]?.rewriteActions,
      false,
    );
    f.log.text = "*I nod.* *waves*";
    assert.equal(
      await f.play({
        ...f.request,
        revision: saved.revision,
        messageId: String(skipActions),
      }),
      null,
    );
  }
  assert.deepEqual(f.lookups, []);
  assert.deepEqual(f.model.selections, []);
});

test("an inactive, superseded, stale or wrong-scope listener and unauthorized publications never admit inference", async (t) => {
  const f = actionFixture(t);
  const id = await f.listening.reserve(f.ownerId, f.dm);
  await assert.rejects(f.play(), changed);
  await f.listening.renew(f.ownerId, id);
  await assert.rejects(f.play(f.post), changed);
  await assert.rejects(f.play({ ...f.request, revision: "old" }), changed);
  await assert.rejects(
    f.service.message("other", f.request, new AbortController().signal),
    missing,
  );
  f.log.author = "user";
  await assert.rejects(f.play(), missing);
  f.log.author = "assistant";
  f.log.missing = true;
  await assert.rejects(f.play(), missing);
  f.log.missing = false;
  await f.listen(f.room);
  await assert.rejects(f.play(), changed);
  f.log.sender = null;
  await assert.rejects(f.play(f.post), missing);
  f.log.sender = f.sender;
  await assert.rejects(f.play({ ...f.post, revision: f.dm.revision }), changed);
  f.channel.memberIds.pop();
  await assert.rejects(f.play(f.post), changed);
  assert.deepEqual(f.lookups, []);
  assert.deepEqual(f.spoken, []);
});

test("a successful action-only reply speaks once, and missing, unsupported or failed models omit actions", async (t) => {
  const f = actionFixture(t);
  await f.listen();
  f.log.text = "*waves*";
  await f.play();
  assert.equal(f.spoken[0]?.text, "I wave.");
  await assert.rejects(f.play(), duplicate);
  const selection = f.saved.get(f.direct)!;
  f.saved.delete(f.direct);
  assert.equal(await f.play({ ...f.request, messageId: "empty" }), null);
  assert.equal(f.model.selections.length, 1);
  f.saved.set(f.direct, selection);
  f.log.text = "*waves* Still here.";
  f.model.select = async () => {
    throw new Error("PRIVATE unsupported");
  };
  await f.play({ ...f.request, messageId: "unsupported" });
  f.model.select = async () => {};
  f.log.text = "*I nod.* *waves* Still here.";
  f.model.finish = async () => {
    throw new Error("PRIVATE failure");
  };
  await f.play({ ...f.request, messageId: "failure" });
  assert.equal(f.model.selections.length, 3);
  assert.equal(f.model.calls.length, 2);
  assert.deepEqual(
    f.spoken.map((v) => v.text),
    ["I wave.", "Still here.", "I nod. Still here."],
  );
});

test("refuse a substituted model or unusable limits and cap a large advertised output", async (t) => {
  const f = actionFixture(t);
  await f.listen();
  f.model.modelId = "replacement";
  await f.play({ ...f.request, messageId: "replacement" });
  f.model.modelId = undefined;
  f.model.maxTokens = 0;
  await f.play({ ...f.request, messageId: "invalid" });
  f.model.maxTokens = 4096;
  await f.play();
  assert.equal(f.model.calls.length, 1);
  assert.equal(f.model.calls[0]![2]?.maxTokens, 768);
  assert.deepEqual(
    f.spoken.map((v) => v.text),
    ["Hello.", "Hello.", "I wave. Hello."],
  );
});

test("never accept partial completions, invalid structure, tools, markup or injected dialogue", async (t) => {
  const f = actionFixture(t);
  await f.listen();
  f.log.text = "Before [pause] *waves* after";
  const valid = { type: "text" as const, text: '{"actions":["I wave."]}' };
  const bad: Partial<AssistantMessage>[] = [
    { stopReason: "length", content: [valid] },
    { stopReason: "error", content: [valid] },
    { stopReason: "aborted", content: [valid] },
    { errorMessage: "PRIVATE", content: [valid] },
    { endTurn: false, content: [valid] },
    {
      content: [
        valid,
        { type: "toolCall", id: "x", name: "noop", arguments: {} },
      ],
    },
    { content: [valid, valid] },
    { content: [] },
    ...[
      "I wave.",
      "{}",
      "[]",
      '{"actions":[]}',
      '{"actions":[3]}',
      '{"actions":[{}]}',
      '{"actions":["I wave.","Extra."]}',
      '{"actions":["I wave."],"speech":"PRIVATE"}',
      '{"actions":[],"actions":["I wave."]}',
      "~~~json\n" + valid.text + "\n~~~",
      ...[
        "",
        "...",
        "waves",
        "waves.",
        "WAVES .",
        "I nod.",
        "Please click this link.",
        "I [pause] wave.",
        "<slow>I wave.</slow>",
        "I wave 🎈.",
        "I wave. Say this too.",
        "Narrator: I wave.",
        "I **wave**.",
        "I wave.\n",
        "I wave at https://example.test",
        "I &#91;pause&#93;",
        "x".repeat(3100),
      ].map((action) => JSON.stringify({ actions: [action] })),
    ].map((text) => ({ content: [{ type: "text" as const, text }] })),
  ];
  for (const [index, answer] of bad.entries()) {
    f.model.answer = { stopReason: "stop", ...answer };
    await f.play({ ...f.request, messageId: "bad" + index });
    assert.equal(f.spoken.at(-1)?.text, "Before [pause] after", String(index));
  }
  assert.equal(f.model.calls.length, bad.length);
  assert.equal(f.spoken.length, bad.length);
});

test("a long listening session cannot evict an earlier paid claim and repeat it", async (t) => {
  const f = actionFixture(t);
  await f.listen();
  const first = f.listening.playback(f.ownerId, f.request)!;
  first.claim();
  for (let index = 1; index < 1024; index++)
    f.listening
      .playback(f.ownerId, { ...f.request, messageId: String(index) })!
      .claim();
  assert.throws(() => first.claim(), duplicate);
  await assert.rejects(
    f.play({ ...f.request, messageId: "over-limit" }),
    duplicate,
  );
  assert.deepEqual(f.lookups, []);
  assert.deepEqual(f.spoken, []);
});

test("only consecutive parts can consume one rewrite or omission, even after the short duplicate guard", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const f = actionFixture(t);
  await f.listen();
  f.log.text =
    "<soft>" +
    "字".repeat(1050) +
    "。 " +
    "言".repeat(700) +
    "。 *I nod.* OK *waves*</soft>";
  for (const part of [-1, 1, 2, 1.5, 48, Number.NaN])
    await assert.rejects(f.play({ ...f.request, part }), invalidPart);
  assert.equal(f.model.calls.length, 0);
  assert.equal(f.spoken.length, 0);
  for (const success of [true, false]) {
    const request = { ...f.request, messageId: "multipart" + success };
    const next = { ...request, part: 1 };
    f.model.answer.content = [
      { type: "text", text: success ? '{"actions":["I wave."]}' : "invalid" },
    ];
    const first = await f.play(request);
    assert.equal(first?.parts, 2);
    assert.equal(
      f.spoken.at(-1)?.text,
      "<soft>" + "字".repeat(1050) + "。</soft>",
    );
    t.mock.timers.tick(3000);
    await assert.rejects(f.play(request), duplicate);
    await assert.rejects(f.play({ ...request, part: 2 }), invalidPart);
    await assert.rejects(f.play({ ...next, messageId: "wrong" }), invalidPart);
    await assert.rejects(f.play({ ...next, revision: "stale" }), invalidPart);
    f.model.answer.content = [
      { type: "text", text: '{"actions":["I should never appear."]}' },
    ];
    assert.equal((await f.play(next))?.parts, 2);
    assert.equal(
      f.spoken.at(-1)?.text,
      "<soft>" +
        "言".repeat(700) +
        "。 I nod. OK" +
        (success ? " — I wave." : "") +
        "</soft>",
    );
    await assert.rejects(f.play(next), invalidPart);
    await assert.rejects(f.play(request), duplicate);
  }
  assert.equal(f.model.calls.length, 2);
  assert.equal(f.spoken.length, 4);
});

test("an action that cannot fit its surrounding styles falls back to dialogue for the entire playback", async (t) => {
  const f = actionFixture(t);
  await f.listen();
  const dialogue = "a".repeat(1800);
  f.log.text =
    "<soft>".repeat(120) +
    "*I nod.* *waves*" +
    "</soft>".repeat(120) +
    dialogue;
  assert.equal((await f.play())?.parts, 2);
  f.saved.delete(f.direct);
  assert.equal((await f.play({ ...f.request, part: 1 }))?.parts, 2);
  assert.equal(f.spoken.map((item) => item.text).join(""), dialogue);
  assert.equal(f.model.calls.length, 1);
});

test("changed text, sender, model, voice, reservation or expiry invalidates the remaining parts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const reason of [
    "text",
    "sender",
    "model",
    "voice",
    "superseded",
    "expiry",
    "drain",
  ]) {
    const f = actionFixture(t);
    const id = await f.listen(f.room);
    f.log.text = "*I nod.* *waves* " + "a".repeat(1800);
    assert.equal((await f.play(f.post))?.parts, 2);
    if (reason === "text") f.log.text = "b".repeat(1800);
    if (reason === "sender") f.log.sender = f.direct;
    if (reason === "model") f.saved.delete(f.sender);
    if (reason === "voice") f.voices.delete(f.sender);
    if (reason === "superseded") await f.listen(f.room);
    if (reason === "drain") await f.service.drain();
    if (reason === "expiry") {
      // A healthy listening heartbeat must not keep an abandoned playback decision alive.
      for (let i = 0; i < 22; i++) {
        t.mock.timers.tick(20_000);
        await f.listening.renew(f.ownerId, id);
      }
    }
    const next = { ...f.post, part: 1 };
    await assert.rejects(
      f.play(next),
      { code: /^READBACK_(MISSING|CHANGED|TEXT)$/ },
      reason,
    );
    await assert.rejects(f.play(next), invalidPart);
    assert.equal(f.model.calls.length, 1, reason);
    assert.equal(f.spoken.length, 1, reason);
    f.listening.clear();
  }
});

test("a late model or credential lookup cannot spend after a change, reset, mute or supersession", async (t) => {
  for (const phase of ["select", "payload"] as const) {
    for (const reason of [
      "reset",
      "delete",
      "text",
      "voice",
      "mute",
      "switch",
      "model",
    ]) {
      const f = actionFixture(t);
      const id = await f.listen();
      const gate = barrier();
      const started = barrier();
      f.model[phase] = async () => {
        started.resolve();
        await gate.promise;
      };
      const pending = f.play();
      await started.promise;
      await assert.rejects(f.play(), duplicate);
      if (reason === "reset") f.listening.reset(f.ownerId, f.direct);
      if (reason === "delete") f.log.missing = true;
      if (reason === "text") f.log.text = "Different *action*";
      if (reason === "voice")
        await f.service.save(f.ownerId, f.direct, f.dm.revision, null);
      if (reason === "mute") f.listening.revoke(f.ownerId, id);
      if (reason === "switch") await f.listen();
      if (reason === "model") f.saved.set(f.direct, f.saved.get(f.sender)!);
      gate.resolve();
      await assert.rejects(
        pending,
        reason === "delete" || reason === "text" ? missing : changed,
        phase + reason,
      );
      await f.service.drain();
      assert.equal(f.model.dispatched, 0);
      assert.equal(f.spoken.length, 0);
    }
  }
});

test("cancellation reaches a running model and a drain waits for non-cancellable work", async (t) => {
  for (const phase of ["lookup", "select", "finish"] as const) {
    const f = actionFixture(t);
    f.log.text = "*I wave* Hello. *nods*";
    await f.listen();
    const browser = new AbortController();
    const started = barrier();
    const gate = barrier();
    const slow = async () => {
      started.resolve();
      await gate.promise;
    };
    if (phase === "lookup") f.log.lookup = slow;
    else f.model[phase] = slow;
    const pending = f.play(f.request, browser.signal);
    await started.promise;
    if (phase !== "select") browser.abort();
    let drained = false;
    const drain = f.service.drain().then(() => {
      drained = true;
    });
    await assert.rejects(pending, changed);
    if (phase === "finish")
      assert.equal(f.model.calls[0]![2]?.signal?.aborted, true);
    assert.equal(drained, false);
    gate.resolve();
    await drain;
    assert.equal(f.model.calls.length, phase === "finish" ? 1 : 0);
    assert.deepEqual(f.spoken, []);
  }
});

test("the deadline covers reading the saved model, resolving it and completing it, without retry", async (t) => {
  for (const phase of ["lookup", "select", "finish"] as const) {
    const f = actionFixture(t, 5);
    f.log.text = "*I wave* Hello. *nods*";
    await f.listen();
    const slow = async () => {
      await delay(35);
    };
    if (phase === "lookup") f.log.lookup = slow;
    else f.model[phase] = slow;
    await f.play();
    assert.equal(f.spoken[0]?.text, "I wave. Hello.");
    await f.service.drain();
    assert.equal(f.model.calls.length, phase === "finish" ? 1 : 0);
    if (phase === "finish")
      assert.equal(f.model.calls[0]![2]?.signal?.aborted, true);
  }
});

test("the original speaker, message and voice are checked after inference, before TTS and before returning audio", async (t) => {
  for (const phase of ["model", "catalog", "speech"]) {
    const f = actionFixture(t);
    await f.listen(f.room);
    const remove = async () => {
      f.log.missing = true;
    };
    if (phase === "model") f.model.finish = remove;
    else if (phase === "catalog") f.log.catalog = remove;
    else f.log.speech = remove;
    await assert.rejects(f.play(f.post), missing);
    assert.equal(f.model.calls.length, 1);
    assert.equal(f.spoken.length, phase === "speech" ? 1 : 0);
  }
});

test("a stalled saved model check after completion fails closed before speech", async (t) => {
  const f = actionFixture(t, 20);
  await f.listen();
  f.model.finish = async () => {
    f.log.lookup = async () => {
      await delay(60);
    };
  };
  await assert.rejects(f.play(), changed);
  await f.service.drain();
  assert.equal(f.model.dispatched, 1);
  assert.deepEqual(f.spoken, []);
});
