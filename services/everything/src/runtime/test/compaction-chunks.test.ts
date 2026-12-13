import assert from "node:assert/strict";
import { test } from "node:test";
import { CompactionFailedError } from "../error/runtime-errors.js";
import {
  eventStream,
  fixture,
  response,
  type RequestBody,
} from "./compaction-fixtures.js";
import {
  eventsNamed,
  exportedText,
  spansNamed,
  startInMemoryTelemetry,
} from "../../telemetry/test/telemetry-fixtures.js";
import {
  telemetryAttributes as attribute,
  telemetryEvents,
  telemetrySpans,
} from "../../telemetry/model/telemetry-attributes.js";

const telemetry = startInMemoryTelemetry({ includeErrorText: true });
const levels = ["low", "medium", "high"];
const partial = () => response("PRIVATE TRUNCATED TEXT", 100, 10, true);
const recent = "KEEP THIS RECENT REPLY " + "abcd".repeat(20_100);
const pressure = () => response(recent, 220_000, 20_100);

/** Read the user text as sent on the wire. */
function input(body: RequestBody) {
  return body.input
    .filter((item) => item.role === "user")
    .map((item) =>
      typeof item.content === "string"
        ? item.content
        : item.content.map((block) => block.text).join(""),
    )
    .join("\n");
}

test("threshold recovery summarizes both prepared ranges in order and keeps the native tail", async (context) => {
  const history = "BEGIN HISTORY " + "🪴".repeat(8000) + " END HISTORY";
  const prefix = "BEGIN PREFIX " + "b".repeat(9000) + " END PREFIX";
  let stage = "";
  const source: Record<string, string[]> = { history: [], prefix: [] };
  const f = await fixture(
    context,
    "high",
    levels,
    (body, index) => {
      if (index === 1) return response("Completed first task.");
      if (index === 2) return pressure();
      if (body.tools?.length) return response("Continued");
      const text = input(body);
      if (!text.startsWith("Earlier notes:")) {
        stage = body.max_output_tokens === 13107 ? "history" : "prefix";
        return partial();
      }
      const chunks = source[stage]!;
      if (chunks.length)
        assert.ok(text.includes(stage + " note " + chunks.length));
      chunks.push(text.split("Next source excerpt:\n")[1]!);
      return response(stage + " note " + chunks.length);
    },
    history,
  );

  await f.session.prompt(prefix);
  const { history: old, prefix: start } = source;
  assert.ok(
    old!.length > 1 && start!.length > 1 && old!.length + start!.length <= 6,
  );
  assert.equal(
    old!.join("").replaceAll("\n\n", ""),
    "[User]: " + history + "[Assistant]: Completed first task.",
  );
  assert.equal(start!.join(""), "[User]: " + prefix);
  const summaries = f.requests.slice(2);
  assert.ok(
    summaries.every(
      (r) =>
        r.reasoning?.effort === "medium" &&
        !r.tools?.length &&
        !r.prompt_cache_key,
    ),
  );
  assert.ok(
    summaries.every(
      (r) =>
        !input(r).includes(recent) &&
        !input(r).includes("PRIVATE TRUNCATED TEXT"),
    ),
  );
  const saved = f.entries();
  const checkpoints = saved.filter((e) => e.type === "compaction");
  assert.equal(checkpoints.length, 1);
  const checkpoint = checkpoints[0]!;
  assert.match(
    checkpoint.summary,
    new RegExp(
      `^history note ${old!.length}[\\s\\S]+prefix note ${start!.length}$`,
    ),
  );
  assert.ok(!checkpoint.fromHook);
  assert.deepEqual(checkpoint.details, { readFiles: [], modifiedFiles: [] });
  assert.equal(checkpoint.usage?.totalTokens, summaries.length * 110);
  const kept = saved.find((e) => e.id === checkpoint.firstKeptEntryId);
  assert.ok(
    kept?.type === "message" && JSON.stringify(kept.message).includes(recent),
  );
  await f.session.prompt("Next task");
  const next = f.requests.at(-1)!;
  assert.equal(next.reasoning?.effort, "high");
  const nextWire = JSON.stringify(next.input);
  assert.ok(
    nextWire.includes(recent) &&
      nextWire.includes("Next task") &&
      nextWire.includes("prefix note"),
  );
  assert.ok(
    !nextWire.includes(history) && !nextWire.includes("PRIVATE TRUNCATED TEXT"),
  );
});

test("reopens the same conversation after failed overflow, recovers on length and retries the pending input once", async (context) => {
  telemetry.reset();
  let failChunks = true;
  let overflow = false;
  const historical = "PRIVATE OLD HISTORY " + "detail ".repeat(2500);
  const retained = "RETAINED USER TURN " + "test ".repeat(18000);
  const f = await fixture(
    context,
    "high",
    levels,
    (body, index) => {
      if (index === 1) return response("Delivered once", 100, 10, false, true);
      if (body.tools?.length) {
        if (overflow) {
          overflow = false;
          return Response.json(
            {
              error: {
                message: "maximum context length exceeded",
                code: "context_length_exceeded",
              },
            },
            { status: 400 },
          );
        }
        return response("Completed turn");
      }
      if (!input(body).startsWith("Earlier notes:") || failChunks)
        return partial();
      return response("Earlier work delivered, with the task still pending.");
    },
    historical,
  );
  await f.session.prompt(retained);
  overflow = true;
  await assert.rejects(f.session.prompt("Pending work"), CompactionFailedError);
  const entries = f.entries();
  assert.equal(entries.filter((e) => e.type === "compaction").length, 0);
  assert.ok(entries.some((e) => e.type === "context_edit"));
  const exported = await telemetry.collect();
  const [failure] = eventsNamed(exported, telemetryEvents.compactionFailed);
  assert.equal(
    failure?.attributes[attribute.category],
    "compaction_output_limit",
  );
  assert.equal(failure?.attributes[attribute.reason], "overflow");
  assert.equal(failure?.attributes[attribute.effort], "medium");
  assert.equal(
    failure?.attributes[attribute.maxOutputTokens],
    f.requests.at(-1)!.max_output_tokens,
  );
  assert.equal(failure?.body, "Context summary reached its output token cap");
  const [span] = spansNamed(exported, telemetrySpans.compaction);
  assert.equal(span?.attributes[attribute.effort], "medium");
  assert.doesNotMatch(
    exportedText(exported),
    /PRIVATE (OLD HISTORY|TRUNCATED TEXT)|Bearer synthetic/,
  );

  await f.reopen();
  failChunks = false;
  overflow = true;
  await f.session.prompt("Continue pending work");
  const after = f.entries();
  assert.deepEqual(after.slice(0, entries.length), entries);
  assert.equal(after.filter((e) => e.type === "compaction").length, 1);
  const retried = f.requests.at(-1)!;
  assert.equal(retried.reasoning?.effort, "high");
  const text = input(retried);
  assert.ok(text.includes(retained) && text.includes("Earlier work delivered"));
  for (const turn of ["Pending work", "Continue pending work"])
    assert.equal(text.split(turn).length, 2);
  assert.deepEqual(f.deliveries, ["Delivered once"]);
});

test("updates a giant previous native checkpoint without dropping its beginning or end", async (context) => {
  telemetry.reset();
  const prior = "PRIOR START " + "p".repeat(72000) + " PRIOR END";
  let phase = 1;
  const updates: string[] = [];
  const f = await fixture(context, "high", levels, (body, index) => {
    if (index === 1) return response("First reply");
    if (body.tools?.length) return pressure();
    if (phase === 1)
      return response(body.max_output_tokens === 13107 ? prior : "Old prefix");
    if (body.max_output_tokens === 13107) return partial();
    if (!input(body).startsWith("Earlier notes:"))
      return response("New prefix");
    updates.push(input(body).split("Next source excerpt:\n")[1]!);
    return response("Updated state");
  });
  await f.session.prompt("First split turn");
  const previous = f.entries().filter((e) => e.type === "compaction")[0]!
    .summary;
  phase = 2;
  await f.session.prompt("New split turn");
  const checkpoints = f.entries().filter((e) => e.type === "compaction");
  assert.equal(checkpoints.length, 2);
  assert.match(checkpoints[1]!.summary, /Updated state[\s\S]+New prefix/);
  assert.ok(updates.length > 1 && updates.length <= 6);
  const combined = updates.join("");
  assert.ok(combined.includes(previous));
  assert.ok(combined.indexOf(previous) < combined.indexOf(recent));
  const recovered = spansNamed(
    await telemetry.collect(),
    telemetrySpans.compaction,
  ).at(-1)!;
  assert.equal(recovered.attributes[attribute.effort], "medium");
  assert.equal(recovered.attributes[attribute.maxOutputTokens], 13107);
});

for (const [stop, answer] of [
  ["empty", () => response("   ")],
  ...["queued", "in_progress", "refusal"].map(
    (status) =>
      [
        status,
        () =>
          eventStream([
            {
              type: "response.output_item.done",
              output_index: 0,
              item: {
                id: "msg_test",
                type: "message",
                content: [
                  status === "refusal"
                    ? { type: "refusal", refusal: "PRIVATE REFUSAL" }
                    : { type: "output_text", text: "Not finished" },
                ],
              },
            },
            {
              type: "response.completed",
              response: {
                id: "res_test",
                status: status === "refusal" ? "completed" : status,
              },
            },
          ]),
      ] as const,
  ),
  ["tool call", () => response("Attempted delivery", 100, 10, false, true)],
  [
    "length with tool call",
    () => response("Attempted delivery", 100, 10, true, true),
  ],
  ["content filter", () => response("Filtered", 100, 10, "content_filter")],
  [
    "provider error quoting the length diagnostic",
    () =>
      Response.json(
        {
          error: {
            message:
              "generation hit the token cap and the summary is incomplete",
          },
        },
        { status: 400 },
      ),
  ],
] as const)
  test(`a native summary ending with ${stop} starts no recovery`, async (context) => {
    const f = await fixture(context, "high", levels, (_body, index) =>
      index === 1
        ? response("First reply")
        : index === 2
          ? pressure()
          : answer(),
    );
    await assert.rejects(
      f.session.prompt("Second turn"),
      CompactionFailedError,
    );
    assert.equal(f.requests.length, 3);
    assert.equal(f.entries().filter((e) => e.type === "compaction").length, 0);
    assert.deepEqual(f.deliveries, []);
  });

test("both halves share one request budget and a later turn can compact the same source", async (context) => {
  let recovered = false;
  const f = await fixture(
    context,
    "high",
    levels,
    (body, index) => {
      if (index === 1) return response("First reply");
      if (index === 2) return pressure();
      if (recovered)
        return response(
          body.tools?.length ? "Continued." : "Safe native summary.",
        );
      return input(body).startsWith("Earlier notes:")
        ? response("Complete first-half note")
        : partial();
    },
    "a".repeat(820000),
  );
  await assert.rejects(
    f.session.prompt("b".repeat(820000)),
    CompactionFailedError,
  );
  const excerpts = f.requests.filter((body) =>
    input(body).startsWith("Earlier notes:"),
  );
  assert.equal(excerpts.length, 4);
  assert.ok(excerpts.every((body) => !input(body).includes("b".repeat(200))));
  assert.equal(f.requests.filter((body) => !body.tools?.length).length, 6);
  const before = f.entries();
  assert.ok(!before.some((entry) => entry.type === "compaction"));
  recovered = true;
  await f.session.prompt("Continue after the budget was exhausted");
  assert.deepEqual(f.entries().slice(0, before.length), before);
  assert.equal(
    f.entries().filter((entry) => entry.type === "compaction").length,
    1,
  );
  assert.ok(JSON.stringify(f.requests.at(-1)!.input).includes(recent));
});

test(
  "abort during the second chunk discards the first note and leaves a concurrent fork independent",
  { timeout: 10_000 },
  async (context) => {
    let block!: () => void;
    const blocked = new Promise<void>((resolve) => {
      block = resolve;
    });
    let received!: (request: RequestBody) => void;
    const forkRequest = new Promise<RequestBody>((resolve) => {
      received = resolve;
    });
    let attempts = 0;
    let resume = false;
    const f = await fixture(
      context,
      "high",
      levels,
      async (body, index, signal) => {
        if (index === 1) return response("First reply.");
        if (index === 2) return pressure();
        if (input(body).includes("Independent task")) {
          received(body);
          return response("Finished the independent task");
        }
        if (resume)
          return response(
            body.tools?.length ? "Continued." : "Safe native summary.",
          );
        if (!input(body).startsWith("Earlier notes:")) return partial();
        if (++attempts === 1) return response("PRIVATE INTERMEDIATE NOTE");
        block();
        await new Promise<void>((_, reject) => {
          signal!.throwIfAborted();
          signal!.addEventListener(
            "abort",
            () => reject(new Error("Aborted")),
            { once: true },
          );
        });
        throw new Error("Unexpected completion");
      },
      "older history ".repeat(1500),
    );
    const turn = f.session.prompt("Second turn");
    await blocked;
    await f.session.subagents!.create({ task: "Independent task" });
    const independent = await forkRequest;
    assert.equal(independent.reasoning?.effort, "high");
    assert.ok(independent.tools?.length);
    assert.ok(!input(independent).includes("PRIVATE INTERMEDIATE NOTE"));
    await f.session.abort("turn");
    await turn;
    const before = f.entries();
    assert.equal(attempts, 2);
    assert.ok(!before.some((entry) => entry.type === "compaction"));
    assert.ok(!JSON.stringify(before).includes("PRIVATE INTERMEDIATE NOTE"));
    resume = true;
    await f.session.prompt("Continue after abort");
    assert.equal(
      f.entries().filter((entry) => entry.type === "compaction").length,
      1,
    );
    assert.deepEqual(f.entries().slice(0, before.length), before);
  },
);

for (const [stop, invalid] of [
  ["empty", () => response(" ")],
  ["tool call", () => response("Do not deliver", 100, 10, false, true)],
  ["output cap", partial],
  ["oversized note", () => response("n".repeat(12000))],
  ["provider refusal", () => response("Filtered", 100, 10, "content_filter")],
] as const)
  test(`a chunk ending with ${stop} abandons earlier complete notes`, async (context) => {
    let chunks = 0;
    const f = await fixture(
      context,
      "high",
      levels,
      (_body, index) => {
        if (index === 1) return response("First reply");
        if (index === 2) return pressure();
        if (index === 3) return partial();
        return ++chunks === 1 ? response("Intermediate note") : invalid();
      },
      "source ".repeat(3000),
    );
    await assert.rejects(
      f.session.prompt("Second turn"),
      CompactionFailedError,
    );
    assert.equal(chunks, 2);
    assert.ok(!f.entries().some((e) => e.type === "compaction"));
    assert.deepEqual(f.deliveries, []);
  });

test("small-window chunks preserve a tool call, its full result and Pi's file references", async (context) => {
  const file = "test/plan.txt";
  const toolText = "TOOL HEAD " + "🌳".repeat(1400) + " TOOL TAIL";
  const f = await fixture(
    context,
    "high",
    levels,
    (_body, index) => {
      if (index === 1) return response("First reply");
      if (index === 2) return response("recent".repeat(1500), 6100, 1000);
      if (index === 3) return partial();
      return response("Saved tool context");
    },
    "Initial request",
    8192,
  );
  const manager = f.manager();
  const first = manager.getEntries().findLast((e) => e.type === "message");
  assert.ok(first?.type === "message" && first.message.role === "assistant");
  manager.appendMessage({
    ...first.message,
    stopReason: "toolUse",
    content: [
      {
        type: "toolCall",
        id: "read_fixture",
        name: "read",
        arguments: { path: file },
      },
    ],
  });
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "read_fixture",
    toolName: "read",
    timestamp: Date.now(),
    isError: false,
    content: [{ type: "text", text: toolText }],
  });
  await f.reopen();
  await f.session.prompt("Now continue");
  const chunks = f.requests.filter((r) =>
    input(r).startsWith("Earlier notes:"),
  );
  assert.ok(chunks.length >= 2);
  for (const body of chunks) {
    assert.ok(
      Buffer.byteLength(JSON.stringify(body.input)) + body.max_output_tokens <
        8192,
    );
    assert.ok(body.max_output_tokens <= 1638);
  }
  const source = chunks
    .map((r) => input(r).split("Next source excerpt:\n")[1])
    .join("");
  assert.ok(
    source.includes(
      '[Assistant tool calls]: read(path="test/plan.txt")\n\n[Tool result for read]: ' +
        toolText,
    ),
  );
  const saved = f.entries().filter((e) => e.type === "compaction");
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0]!.details, { readFiles: [file], modifiedFiles: [] });
  assert.ok(
    saved[0]!.summary.includes("<read-files>\n" + file + "\n</read-files>"),
  );
});

test("a later HTTP failure records the failing chunk's limits and status without source or provider text", async (context) => {
  telemetry.reset();
  const f = await fixture(
    context,
    "off",
    ["none", "medium"],
    (_body, index) => {
      if (index === 1) return response("First reply");
      if (index === 2) return pressure();
      if (index === 3) return partial();
      return Response.json(
        {
          error: {
            message: "PRIVATE PROVIDER ECHO",
            code: "invalid_request_error",
          },
        },
        { status: 400 },
      );
    },
  );
  await assert.rejects(f.session.prompt("Second turn"), CompactionFailedError);
  assert.equal(f.requests.length, 4);
  const exported = await telemetry.collect();
  const [failure] = eventsNamed(exported, telemetryEvents.compactionFailed);
  assert.equal(failure?.attributes[attribute.category], "invalid_request");
  assert.equal(failure?.attributes[attribute.httpStatus], 400);
  assert.equal(failure?.attributes[attribute.effort], "none");
  assert.equal(failure?.attributes[attribute.maxOutputTokens], 8192);
  assert.doesNotMatch(
    exportedText(exported),
    /PRIVATE PROVIDER ECHO|PRIVATE TRUNCATED TEXT/,
  );
});

test("a normal turn reaching its full output cap makes no chunk requests", async (context) => {
  const f = await fixture(
    context,
    "high",
    levels,
    () => response("Ordinary partial reply", 100, 32768, true),
    "Summarization failed: generation hit the token cap and the summary is incomplete",
  );
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0]!.reasoning?.effort, "high");
  assert.equal(f.entries().filter((e) => e.type === "compaction").length, 0);
});

test("a successful native history summary and chunked prefix must fit the combined budget", async (context) => {
  const f = await fixture(
    context,
    "high",
    levels,
    (_body, index) => {
      if (index === 1) return response("First reply");
      if (index === 2) return pressure();
      if (index === 3) return response("a".repeat(31_000));
      if (index === 4) return partial();
      return response("b".repeat(3000));
    },
    "previous work ".repeat(10000),
  );
  await assert.rejects(f.session.prompt("Second turn"), CompactionFailedError);
  assert.equal(f.requests.length, 5);
  assert.ok(!f.entries().some((entry) => entry.type === "compaction"));
});
