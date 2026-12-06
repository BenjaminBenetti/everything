import assert from "node:assert/strict";
import { test } from "node:test";
import type { UpgradeStatus } from "@everything/upgrade-contracts";
import { UpgradeInProgressError } from "../../upgrade/error/upgrade-errors.js";
import { createHttpApplication } from "../factory/http-application.js";

const status: UpgradeStatus = {
  availability: "ready",
  currentVersion: "0.1.0",
  latestVersion: "0.2.0",
  versionsChecked: true,
  lastUpgrade: null,
};

/** The API with verifiers accepting only "everything" or only "artifact", and recorded requests. */
async function application(
  context: {
    after: (cleanup: () => Promise<void>) => void;
  },
  committed = true,
) {
  const requested: string[] = [];
  const readinessAsked: string[] = [];
  const app = await createHttpApplication({
    readinessVerifier: {
      verify: async (token) => {
        if (token !== "artifact") throw new Error("rejected");
        return { subject: "system:serviceaccount:everything:artifact" };
      },
    },
    readiness: {
      committed: async (chart) => {
        readinessAsked.push(chart);
        return committed;
      },
    },
    verifier: {
      verify: async (token) => {
        if (token !== "everything") throw new Error("rejected");
        return { subject: "system:serviceaccount:everything:everything" };
      },
    },
    upgrades: {
      status: async () => status,
      start: async ({ version }) => {
        if (version === "0.3.0") throw new UpgradeInProgressError();
        requested.push(version);
        return status;
      },
    },
  });
  context.after(() => app.close());
  return { app, requested, readinessAsked: () => readinessAsked.length };
}

const caller = { authorization: "Bearer everything" };

test("only Everything's token reaches the upgrade routes; probes stay open", async (context) => {
  const { app, requested } = await application(context);
  assert.equal((await app.inject({ url: "/health/ready" })).statusCode, 200);
  for (const headers of [{}, { authorization: "Bearer teammate" }]) {
    assert.equal(
      (await app.inject({ url: "/v1/upgrade", headers })).statusCode,
      401,
    );
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/v1/upgrade",
          headers,
          payload: { version: "0.2.0" },
        })
      ).statusCode,
      401,
    );
  }
  assert.deepEqual(requested, []);
});

test("reports status and starts upgrades to well-formed versions", async (context) => {
  const { app, requested } = await application(context);
  const read = await app.inject({ url: "/v1/upgrade", headers: caller });
  assert.equal(read.statusCode, 200);
  assert.deepEqual(read.json(), status);
  const started = await app.inject({
    method: "POST",
    url: "/v1/upgrade",
    headers: caller,
    payload: { version: "0.2.0" },
  });
  assert.equal(started.statusCode, 202);
  const conflict = await app.inject({
    method: "POST",
    url: "/v1/upgrade",
    headers: caller,
    payload: { version: "0.3.0" },
  });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().code, "UPGRADE_IN_PROGRESS");
  for (const payload of [
    {},
    { version: "v0.2.0" },
    { version: "0.2.0 --set x=y" },
    { version: "latest" },
    { version: "0.2.0", chart: "oci://elsewhere.test/x" },
  ])
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/v1/upgrade",
          headers: caller,
          payload,
        })
      ).statusCode,
      400,
      JSON.stringify(payload),
    );
  assert.deepEqual(requested, ["0.2.0"]);
});

const artifact = { authorization: "Bearer artifact" };
/** The artifact service's question, naming the chart it was rendered from. */
const asking = { ...artifact, "x-everything-chart": "everything-0.18.0" };

test("only the artifact service's token reaches release readiness, and it reaches nothing else", async (context) => {
  const { app, requested, readinessAsked } = await application(context);
  for (const headers of [{}, caller, { authorization: "Bearer teammate" }])
    assert.equal(
      (await app.inject({ url: "/v1/release-readiness", headers })).statusCode,
      401,
      JSON.stringify(headers),
    );
  assert.equal(readinessAsked(), 0);
  // The artifact service's token is refused by the upgrade routes, read or write.
  assert.equal(
    (await app.inject({ url: "/v1/upgrade", headers: artifact })).statusCode,
    401,
  );
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/v1/upgrade",
        headers: artifact,
        payload: { version: "0.2.0" },
      })
    ).statusCode,
    401,
  );
  assert.deepEqual(requested, []);
  // Everything's token still reaches its own routes.
  assert.equal(
    (await app.inject({ url: "/v1/upgrade", headers: caller })).statusCode,
    200,
  );
});

test("release readiness answers only whether the release is committed, never cached", async (context) => {
  for (const committed of [true, false]) {
    const { app, readinessAsked } = await application(context, committed);
    for (let attempt = 0; attempt < 2; attempt++) {
      const answer = await app.inject({
        url: "/v1/release-readiness",
        headers: asking,
      });
      assert.equal(answer.statusCode, 200);
      assert.deepEqual(answer.json(), { committed });
      assert.equal(answer.headers["cache-control"], "no-store");
    }
    assert.equal(readinessAsked(), 2);
  }
  {
    // A question naming no chart is not committed, and isn't passed on.
    const { app, readinessAsked } = await application(context);
    const unnamed = await app.inject({
      url: "/v1/release-readiness",
      headers: artifact,
    });
    assert.deepEqual(
      [unnamed.statusCode, unnamed.json()],
      [200, { committed: false }],
    );
    assert.equal(readinessAsked(), 0);
  }
  const { app, readinessAsked } = await application(context);
  // It takes no input: no query, body, or other method selects what Helm reads.
  for (const request of [
    { method: "POST" as const, url: "/v1/release-readiness" },
    { method: "PUT" as const, url: "/v1/release-readiness" },
    { method: "GET" as const, url: "/v1/release-readiness/history" },
    { method: "GET" as const, url: "/v1/release-history" },
  ])
    assert.equal(
      (await app.inject({ ...request, headers: artifact })).statusCode,
      404,
      `${request.method} ${request.url}`,
    );
  assert.equal(readinessAsked(), 0);
});
