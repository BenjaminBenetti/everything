import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomBytes } from "node:crypto";
import assert from "node:assert/strict";
const nativeFetch = globalThis.fetch;

export async function localPort() {
  const s = createServer();
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, "exit");
  child.kill();
  await ended;
}
/** Exercise the stock registry and realm admission protocol with disposable loopback ports. */
export async function nativeAdmission(dir, binary, store, upstream) {
  const token = randomBytes(32).toString("hex"),
    child = spawn(binary, ["admission", dir, store, upstream], {
      env: { FIXTURE_ADMISSION_TOKEN: token },
      stdio: ["ignore", "pipe", "ignore"],
    });
  try {
    const [bytes] = await Promise.race([
      once(child.stdout, "data"),
      once(child, "exit").then(() => {
        throw new Error("Native admission did not open.");
      }),
    ]);
    const [url, control] = bytes.toString().trim().split(" ");
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.match(control, /^http:\/\/127\.0\.0\.1:\d+$/);
    return { url, control, token, close: () => stop(child) };
  } catch (error) {
    await stop(child);
    throw error;
  }
}
/** The actual Distribution binary reads tags, manifests and layers through its ordinary HTTP API. */
export async function nativeRegistry(dir, driver) {
  const binary = process.env.FIXTURE_REGISTRY;
  assert.ok(binary, "Provide the chart-version Distribution 3.1.2 executable.");
  const port = await localPort(),
    origin = "http://127.0.0.1:" + port;
  const config = join(dir, "registry.yaml");
  await writeFile(
    config,
    [
      "version: 0.1",
      "log: {level: error}",
      "storage:",
      "  filesystem:",
      "    rootdirectory: " + JSON.stringify(join(dir, "images")),
      "http:",
      "  addr: 127.0.0.1:" + port,
      "  secret: " + randomBytes(32).toString("hex"),
    ].join("\n"),
    { mode: 0o600 },
  );
  const log = await open(join(dir, "registry.log"), "w", 0o600);
  const child = spawn(binary, ["serve", config], {
    env: {
      HOME: dir,
      PATH: "/usr/bin:/bin",
      OTEL_TRACES_EXPORTER: "none",
      OTEL_METRICS_EXPORTER: "none",
    },
    stdio: ["ignore", log.fd, log.fd],
  });
  await log.close();
  let admission;
  try {
    admission = await nativeAdmission(dir, driver, "images", origin);
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try {
        if ((await nativeFetch(admission.url + "/v2/")).status === 200) {
          ready = true;
          break;
        }
      } catch {}
      if (child.exitCode !== null) break;
      await delay(60);
    }
    assert.ok(ready, "Registry did not become ready on its disposable port.");
    return {
      admission,
      async pull(app, refs) {
        const base =
          admission.url + "/v2/artifacts/" + app.replaceAll("-", "") + "/";
        const layers = [];
        for (const ref of refs) {
          const r = await nativeFetch(base + "manifests/build-" + ref.Build, {
            headers: { Accept: "application/vnd.oci.image.manifest.v1+json" },
          });
          assert.equal(r.status, 200, "pull build-" + ref.Build);
          assert.equal(r.headers.get("docker-content-digest"), ref.Digest);
          const manifest = await r.json();
          for (const descriptor of [manifest.config, ...manifest.layers]) {
            const blob = await nativeFetch(base + "blobs/" + descriptor.digest);
            assert.equal(blob.status, 200);
            const bytes = Buffer.from(await blob.arrayBuffer());
            if (manifest.layers.includes(descriptor)) layers.push(bytes);
            assert.equal(
              "sha256:" + createHash("sha256").update(bytes).digest("hex"),
              descriptor.digest,
            );
          }
        }
        return layers;
      },
      async close() {
        await admission.close();
        await stop(child);
      },
    };
  } catch (error) {
    await admission?.close();
    await stop(child);
    throw error;
  }
}
