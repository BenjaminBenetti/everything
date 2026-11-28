import { createServer } from "node:http";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import assert from "node:assert/strict";

/** This disposable installation runs no identity server, Fleet daemon or telemetry backend. Mark
 * those fixture categories empty. Actual app writers drain through their separate production gate. */
export async function absentStores(root) {
  const servers = [];
  for (const store of ["runtime", "realm", "fleet-definitions", "telemetry"]) {
    const dir = join(root, "owners", store, "private");
    await mkdir(dir, { recursive: true });
    let active;
    const server = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const b of req) chunks.push(b);
        const input = JSON.parse(Buffer.concat(chunks)),
          op = req.url.slice(1);
        let out = {};
        if (op === "probe") {
        } else if (store === "runtime") {
          if (op === "pause") {
            assert.ok(!active);
            active = input.id;
          } else {
            assert.equal(op, "resume");
            active = undefined;
          }
        } else if (op === "inspect")
          out = {
            revision: "0".repeat(64),
            totals: { files: 0, directories: 1, bytes: 0 },
          };
        else if (["capture", "stage", "validate"].includes(op)) {
          assert.match(input.job, /^job-[0-9]+$/);
          const path = join(root, "jobs", input.job, "projection", store);
          if (op === "capture") await mkdir(path);
          else assert.deepEqual(await readdir(path), []);
        } else assert.ok(["abort", "commit"].includes(op));
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(out));
      } catch {
        res.writeHead(409).end();
      }
    });
    server.listen(join(dir, "owner.sock"));
    await once(server, "listening");
    servers.push(server);
  }
  return () => Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
}
