import { spawn } from "node:child_process";
import { mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import {
  RetainedOwner,
  observeServer,
} from "../../../../../services/everything/build/telemetry/backup/retained-owner.js";
const nativeFetch = globalThis.fetch;
async function port() {
  const s = createServer();
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}
/** Run the actual pinned OpenObserve binary under the production maintenance supervisor and
 * point the same release owner at its disposable database and volumes. */
export async function nativeObserve(dir, supervisor, site) {
  const p = await port(),
    g = await port(),
    root = join(dir, "observe-data"),
    socket = join(dir, "observe-private", "owner.sock"),
    token = randomBytes(32).toString("hex"),
    password = "Ot1-" + randomBytes(24).toString("hex"),
    email = "everything@telemetry.local";
  await mkdir(root, { mode: 0o700 });
  assert.ok(
    process.env.FIXTURE_OPENOBSERVE,
    "Set FIXTURE_OPENOBSERVE to the chart-pinned offline binary.",
  );
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: dir,
    OBSERVE_NATIVE_EXECUTABLE: process.env.FIXTURE_OPENOBSERVE,
    OBSERVE_CONTROL_SOCKET: socket,
    OBSERVE_HEALTH_ADDR: "127.0.0.1:0",
    ZO_HTTP_ADDR: "127.0.0.1",
    ZO_HTTP_PORT: String(p),
    ZO_GRPC_ADDR: "127.0.0.1",
    ZO_GRPC_PORT: String(g),
    ZO_DATA_DIR: root,
    ZO_LOCAL_MODE: "true",
    ZO_LOCAL_MODE_STORAGE: "disk",
    ZO_ROOT_USER_EMAIL: email,
    ZO_ROOT_USER_PASSWORD: password,
    ZO_TELEMETRY: "false",
    ZO_MMDB_DISABLE_DOWNLOAD: "true",
    ZO_MODEL_PRICING_ENABLED: "false",
    ZO_REGEX_PATTERNS_SOURCE_URL: "",
    ZO_UI_ENABLED: "false",
    ZO_SWAGGER_ENABLED: "false",
    ZO_MCP_ENABLED: "false",
    ZO_PROMETHEUS_ENABLED: "false",
    ZO_QUERY_HISTORY_ENABLED: "false",
    ZO_MEMORY_CACHE_MAX_SIZE: "64",
    ZO_MEMORY_CACHE_DATAFUSION_MAX_SIZE: "128",
    ZO_MEM_TABLE_MAX_SIZE: "64",
    ZO_MAX_FILE_SIZE_IN_MEMORY: "16",
    ZO_HTTP_WORKER_NUM: "1",
    ZO_QUERY_THREAD_NUM: "1",
    ZO_FILE_MOVE_THREAD_NUM: "1",
    ZO_FILE_MERGE_THREAD_NUM: "1",
    ZO_MEM_DUMP_THREAD_NUM: "1",
    RAYON_NUM_THREADS: "1",
    TOKIO_WORKER_THREADS: "1",
  };
  const log = await open(join(dir, "observe-test.log"), "w", 0o600);
  const proc = spawn(supervisor, [], {
    env,
    stdio: ["ignore", log.fd, log.fd],
  });
  const ended = once(proc, "exit");
  await log.close();
  const origin = "http://127.0.0.1:" + p,
    base = origin + "/api/default",
    headers = {
      authorization:
        "Basic " + Buffer.from(email + ":" + password).toString("base64"),
      "content-type": "application/json",
    };
  const server = observeServer(new RetainedOwner(root, socket), token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  async function ready() {
    for (let i = 0; i < 200; i++) {
      if (proc.exitCode !== null) break;
      try {
        if ((await nativeFetch(origin + "/healthz")).ok) return;
      } catch {}
      await sleep(100);
    }
    const tail = (await readFile(join(dir, "observe-test.log"), "utf8"))
      .split("\n")
      .filter((s) =>
        /server stopped|Starting HTTP server|panicked|Error:|supervisor stopped| ERROR /.test(
          s,
        ),
      )
      .slice(-6)
      .map((s) => s.slice(0, 220));
    throw new Error(
      "Native OpenObserve fixture did not start (supervisor " +
        proc.exitCode +
        "). " +
        tail.join(" "),
    );
  }
  async function append(message) {
    const r = await nativeFetch(base + "/everything/_json", {
      method: "POST",
      headers,
      body: JSON.stringify([{ message, owner: "fixture" }]),
    });
    assert.equal(r.status, 200);
    assert.ok((await r.json()).status.every((v) => v.successful === 1));
  }
  async function search(type) {
    await ready();
    const now = Date.now() * 1000;
    const r = await nativeFetch(base + "/_search?type=" + type, {
      method: "POST",
      headers,
      body: JSON.stringify({
        query: {
          sql: 'SELECT * FROM "everything" ORDER BY _timestamp',
          start_time: now - 3600000000,
          end_time: now + 1000000,
          from: 0,
          size: 50,
        },
      }),
    });
    assert.equal(r.status, 200);
    return (await r.json()).hits;
  }
  async function close() {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill();
      await ended;
    }
    await new Promise((r) => server.close(r));
  }
  try {
    await ready();
    await append(site + " telemetry");
    const now = BigInt(Date.now()) * 1000000n;
    const r = await nativeFetch(base + "/v1/traces", {
      method: "POST",
      headers: { ...headers, "stream-name": "everything" },
      body: JSON.stringify({
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: "service.name", value: { stringValue: "fixture" } },
              ],
            },
            scopeSpans: [
              {
                scope: { name: "test" },
                spans: [
                  {
                    traceId: "abcdef0123456789abcdef0123456789",
                    spanId: "abcdef0123456789",
                    name: site + " operation",
                    kind: 2,
                    startTimeUnixNano: String(now - 10000n),
                    endTimeUnixNano: String(now),
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    assert.equal(r.status, 200);
    return {
      url: "http://127.0.0.1:" + server.address().port,
      token,
      ready,
      append,
      search,
      close,
      root,
    };
  } catch (e) {
    await close();
    throw e;
  }
}
