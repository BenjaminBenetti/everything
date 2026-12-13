import assert from "node:assert/strict";
import { test } from "node:test";
import { CompactionFailedError } from "../error/runtime-errors.js";
import { fixture, response } from "./compaction-fixtures.js";

/** Cross the threshold on the second turn. Its final reply fills Pi's retained tail. */
function normalSummary(index: number) {
  switch (index) {
    case 1:
      return response("First reply");
    case 2:
      return response("abcd".repeat(20_100), 220_000, 20_100);
    case 3:
      return response("History checkpoint");
    case 4:
      return response("Turn prefix checkpoint");
    case 5:
      return response("Next reply");
    default:
      throw new Error("Unexpected provider request");
  }
}

for (const [selected, levels, ordinary, summary] of [
  ["high", ["low", "medium", "high"], "high", "medium"],
  ["max", ["minimal", "low", "max"], "max", "low"],
  ["xhigh", ["minimal", "xhigh"], "xhigh", "minimal"],
  ["medium", ["medium", "high"], "medium", "medium"],
  ["low", ["low", "medium"], "low", "low"],
  ["minimal", ["minimal", "medium"], "minimal", "minimal"],
  ["off", ["none", "medium"], "none", "none"],
  ["high", ["none", "high"], "high", "none"],
  ["high", ["high"], "high", undefined],
  ["off", [], undefined, undefined],
  ["off", undefined, undefined, undefined],
] as const) {
  test(`automatic compaction with ${selected} selected and ${levels === undefined ? "unreported" : levels.join("/") || "no"} levels`, async (context) => {
    const { session, requests, entries } = await fixture(
      context,
      selected,
      levels,
      (_body, index) => normalSummary(index),
    );
    await session.prompt("Second turn");
    await session.prompt("Continue after compaction");
    assert.deepEqual(
      requests.map((request) => request.reasoning?.effort),
      [ordinary, ordinary, summary, summary, ordinary],
    );
    assert.deepEqual(
      requests.map((request) => request.max_output_tokens),
      [32768, 32768, 13107, 8192, 32768],
    );
    assert.deepEqual(
      requests.map((request) => Boolean(request.prompt_cache_key)),
      [true, true, false, false, true],
    );
    assert.deepEqual(
      requests.map((request) => Boolean(request.tools?.length)),
      [true, true, false, false, true],
    );
    const saved = entries();
    const checkpoints = saved.filter((entry) => entry.type === "compaction");
    assert.equal(checkpoints.length, 1);
    assert.match(
      checkpoints[0]!.summary,
      /History checkpoint[\s\S]+Turn prefix checkpoint/,
    );
    assert.deepEqual(
      saved
        .filter((entry) => entry.type === "thinking_level_change")
        .map((entry) => entry.thinkingLevel),
      [selected],
    );
  });
}

test("an incomplete turn-prefix summary still fails compaction and saves no partial checkpoint", async (context) => {
  const { session, requests, entries } = await fixture(
    context,
    "high",
    ["medium", "high"],
    (_body, index) =>
      index >= 4
        ? response("Partial prefix", 100, 10, true)
        : normalSummary(index),
  );
  await assert.rejects(session.prompt("Second turn"), CompactionFailedError);
  assert.deepEqual(
    requests.map((request) => request.reasoning?.effort),
    ["high", "high", "medium", "medium", "medium"],
  );
  assert.ok(!entries().some((entry) => entry.type === "compaction"));
});
