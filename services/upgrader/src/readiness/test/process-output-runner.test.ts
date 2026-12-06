import assert from "node:assert/strict";
import { test } from "node:test";
import { ProcessOutputRunner } from "../adapter/process-output-runner.js";

const runner = new ProcessOutputRunner();
const node = process.execPath;
const limits = { timeoutMs: 5_000, maxBytes: 1024 };

test("returns standard output and never error output", async () => {
  assert.equal(
    await runner.output(
      node,
      ["-e", 'process.stdout.write("[]"); process.stderr.write("secret-ish")'],
      limits,
    ),
    "[]",
  );
});

test("a failing program rejects without its error output", async () => {
  await assert.rejects(
    runner.output(
      node,
      ["-e", 'process.stderr.write("token=abc"); process.exit(3)'],
      limits,
    ),
    (error: Error) => !error.message.includes("token"),
  );
});

test("a program that runs too long is killed", async () => {
  const started = Date.now();
  await assert.rejects(
    runner.output(node, ["-e", "setInterval(() => {}, 1000)"], {
      timeoutMs: 200,
      maxBytes: 1024,
    }),
    /ran too long/,
  );
  assert.ok(Date.now() - started < 3_000);
});

test("a program that prints too much is killed", async () => {
  await assert.rejects(
    runner.output(
      node,
      ["-e", 'setInterval(() => process.stdout.write("x".repeat(4096)), 5)'],
      { timeoutMs: 5_000, maxBytes: 16 * 1024 },
    ),
    /printed too much/,
  );
});

test("a missing program rejects", async () => {
  await assert.rejects(
    runner.output("/nonexistent/helm", [], limits),
    /could not run/,
  );
});
