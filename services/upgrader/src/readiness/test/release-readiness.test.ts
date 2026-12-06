import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HelmReleaseReadiness,
  historyMaxBytes,
  historyTimeoutMs,
} from "../adapter/helm-release-readiness.js";
import type { OutputRunner } from "../interface/output-runner.js";
import { isCommittedRevision } from "../model/release-revision.js";

const expectedChart = "everything-0.18.0";

/** One revision as `helm history --output json` prints it. */
function revision(fields: Record<string, unknown> = {}) {
  return {
    revision: 4,
    updated: "2026-12-06T04:00:00.000000000Z",
    status: "deployed",
    chart: expectedChart,
    app_version: "0.18.0",
    description: "Upgrade complete",
    ...fields,
  };
}

test("only one deployed revision of this upgrader's own chart is committed", () => {
  assert.equal(
    isCommittedRevision(JSON.stringify([revision()]), expectedChart),
    true,
  );
  const refused: [string, string][] = [
    [
      "pending upgrade",
      JSON.stringify([revision({ status: "pending-upgrade" })]),
    ],
    [
      "pending install",
      JSON.stringify([revision({ status: "pending-install" })]),
    ],
    [
      "pending rollback",
      JSON.stringify([revision({ status: "pending-rollback" })]),
    ],
    ["failed upgrade", JSON.stringify([revision({ status: "failed" })])],
    ["superseded", JSON.stringify([revision({ status: "superseded" })])],
    ["uninstalling", JSON.stringify([revision({ status: "uninstalling" })])],
    [
      "a rollback to the previous chart",
      JSON.stringify([
        revision({
          revision: 5,
          chart: "everything-0.17.0",
          description: "Rollback to 3",
        }),
      ]),
    ],
    [
      "a newer chart",
      JSON.stringify([revision({ chart: "everything-0.19.0" })]),
    ],
    ["another chart", JSON.stringify([revision({ chart: "other-0.18.0" })])],
    ["a chart name only", JSON.stringify([revision({ chart: "everything" })])],
    ["no revisions", "[]"],
    ["two revisions", JSON.stringify([revision({ revision: 3 }), revision()])],
    ["no revision number", JSON.stringify([revision({ revision: undefined })])],
    ["revision zero", JSON.stringify([revision({ revision: 0 })])],
    ["a revision string", JSON.stringify([revision({ revision: "4" })])],
    ["an object", JSON.stringify(revision())],
    ["null", "null"],
    ["a table", "REVISION\tSTATUS\n4\tdeployed"],
    ["garbage", "\u0000{not json"],
    ["empty", ""],
  ];
  for (const [name, output] of refused)
    assert.equal(isCommittedRevision(output, expectedChart), false, name);
});

/** A runner answering with the given output, or failure, and recording each run. */
function runner(answer: () => Promise<string>) {
  const runs: { program: string; args: readonly string[]; limits: unknown }[] =
    [];
  const fake: OutputRunner = {
    output: async (program, args, limits) => {
      runs.push({ program, args, limits });
      return answer();
    },
  };
  return { fake, runs };
}

const release = { name: "everything", namespace: "everything", expectedChart };

test("Helm reads only the configured release's latest revision, bounded", async () => {
  const { fake, runs } = runner(async () => JSON.stringify([revision()]));
  const readiness = new HelmReleaseReadiness(release, fake);
  assert.equal(await readiness.committed(), true);
  assert.deepEqual(runs, [
    {
      program: "helm",
      args: [
        "history",
        "everything",
        "--namespace",
        "everything",
        "--max",
        "1",
        "--output",
        "json",
      ],
      limits: { timeoutMs: historyTimeoutMs, maxBytes: historyMaxBytes },
    },
  ]);
  // Nothing is remembered: each question runs Helm again.
  assert.equal(await readiness.committed(), true);
  assert.equal(runs.length, 2);
});

test("a failed, timed-out, or oversized Helm run is not committed", async () => {
  for (const failure of [
    "helm failed",
    "helm ran too long",
    "helm printed too much",
  ]) {
    const { fake } = runner(async () => {
      throw new Error(failure);
    });
    assert.equal(
      await new HelmReleaseReadiness(release, fake).committed(),
      false,
      failure,
    );
  }
});

test("concurrent questions share one Helm run, and the next question runs it again", async () => {
  let finish: (output: string) => void = () => {};
  const { fake, runs } = runner(
    () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  const readiness = new HelmReleaseReadiness(release, fake);
  const first = readiness.committed();
  const second = readiness.committed();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runs.length, 1);
  finish(JSON.stringify([revision({ status: "pending-upgrade" })]));
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
  const third = readiness.committed();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runs.length, 2);
  finish(JSON.stringify([revision()]));
  assert.equal(await third, true);
});
