import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  releaseReadinessTimeoutMs,
  UpgraderReleaseCommitment,
} from "../adapter/upgrader-release-commitment.js";

/** The chart this service was rendered from. */
const chart = "everything-0.18.0";

/** A token file holding the given token, removed after the test. */
async function tokenFile(
  context: { after: (cleanup: () => Promise<void>) => void },
  token = "projected-token\n",
): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "upgrader-token-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "token");
  await writeFile(file, token, { mode: 0o600 });
  return file;
}

/** Record each request and answer with the given response. */
function upgrader(answer: () => Response | Promise<Response>) {
  const requests: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (input, init) => {
    requests.push({ url: String(input), init: init ?? {} });
    return answer();
  }) as typeof fetch;
  return { fetcher, requests };
}

test("asks the upgrader's readiness route with the projected token, bounded, and accepts only committed", async (context) => {
  const file = await tokenFile(context);
  const { fetcher, requests } = upgrader(() =>
    Response.json({ committed: true }),
  );
  const commitment = new UpgraderReleaseCommitment(
    { url: "http://upgrader:8080", tokenFile: file, chart },
    fetcher,
  );
  assert.equal(await commitment.committed(), true);
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request!.url, "http://upgrader:8080/v1/release-readiness");
  assert.equal(request!.init.method, "GET");
  assert.equal(request!.init.redirect, "error");
  assert.ok(request!.init.signal instanceof AbortSignal);
  assert.equal(
    new Headers(request!.init.headers).get("authorization"),
    "Bearer projected-token",
  );
  // It names its own chart, which only the upgrader's own chart matches; nothing else is sent.
  assert.deepEqual([...new Headers(request!.init.headers).keys()].sort(), [
    "accept",
    "authorization",
    "x-everything-chart",
  ]);
  assert.equal(
    new Headers(request!.init.headers).get("x-everything-chart"),
    chart,
  );
  assert.equal(request!.init.body, undefined);
  assert.ok(
    releaseReadinessTimeoutMs > 5_000 && releaseReadinessTimeoutMs <= 10_000,
  );
});

test("the token is read again for each question, as the kubelet rotates it", async (context) => {
  const file = await tokenFile(context, "first");
  const { fetcher, requests } = upgrader(() =>
    Response.json({ committed: true }),
  );
  const commitment = new UpgraderReleaseCommitment(
    { url: "http://upgrader:8080", tokenFile: file, chart },
    fetcher,
  );
  await commitment.committed();
  await writeFile(file, "second");
  await commitment.committed();
  assert.deepEqual(
    requests.map((r) => new Headers(r.init.headers).get("authorization")),
    ["Bearer first", "Bearer second"],
  );
});

test("anything but exactly a committed answer is not committed", async (context) => {
  const file = await tokenFile(context);
  const answers: [string, () => Response | Promise<Response>][] = [
    ["not committed", () => Response.json({ committed: false })],
    ["unauthorized", () => new Response(null, { status: 401 })],
    ["unavailable", () => new Response(null, { status: 503 })],
    [
      "a created answer",
      () => Response.json({ committed: true }, { status: 201 }),
    ],
    [
      "a redirect",
      () => new Response(null, { status: 302, headers: { location: "/" } }),
    ],
    ["an extra field", () => Response.json({ committed: true, revision: 4 })],
    ["a string", () => Response.json({ committed: "true" })],
    ["an array", () => Response.json([{ committed: true }])],
    ["null", () => Response.json(null)],
    ["not JSON", () => new Response("committed")],
    ["empty", () => new Response("")],
    [
      "too long",
      () =>
        new Response(JSON.stringify({ committed: true }) + " ".repeat(4096)),
    ],
    [
      "a network failure",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
    [
      "a timeout",
      () => {
        throw new DOMException("The operation timed out", "TimeoutError");
      },
    ],
  ];
  for (const [name, answer] of answers) {
    const { fetcher } = upgrader(answer);
    assert.equal(
      await new UpgraderReleaseCommitment(
        { url: "http://upgrader:8080", tokenFile: file, chart },
        fetcher,
      ).committed(),
      false,
      name,
    );
  }
});

test("without a readable token it does not ask and is not committed", async (context) => {
  const empty = await tokenFile(context, "  \n");
  for (const file of [empty, path.join(path.dirname(empty), "missing")]) {
    const { fetcher, requests } = upgrader(() =>
      Response.json({ committed: true }),
    );
    assert.equal(
      await new UpgraderReleaseCommitment(
        { url: "http://upgrader:8080", tokenFile: file, chart },
        fetcher,
      ).committed(),
      false,
    );
    assert.equal(requests.length, 0);
  }
});

test("a real request past the timeout is abandoned as not committed", async (context) => {
  const file = await tokenFile(context);
  const { createServer } = await import("node:http");
  const server = createServer(() => {
    // Never answers.
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as { port: number };
  const started = Date.now();
  const abortingFetch = ((input: string | URL | Request, init?: RequestInit) =>
    fetch(input, {
      ...init,
      signal: AbortSignal.timeout(200),
    })) as typeof fetch;
  assert.equal(
    await new UpgraderReleaseCommitment(
      { url: `http://127.0.0.1:${port}`, tokenFile: file, chart },
      abortingFetch,
    ).committed(),
    false,
  );
  assert.ok(Date.now() - started < 5_000);
});
