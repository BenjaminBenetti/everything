// Only the fixture owns these empty stores. The four native owners and coordinator are the stock
// binaries. A held stage reply lets the test kill the coordinator after real PG transactions vote.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";

export async function emptyReleaseStores(sockets, jobs) {
  const servers = [];
  let paused, hold, notify;
  const empty = [
    "content",
    "images",
    "app-disks",
    "credentials",
    "realm",
    "fleet-definitions",
    "telemetry",
  ];
  for (const store of ["runtime", ...empty]) {
    const directory = join(sockets, store, "private");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const server = createServer(async (req, res) => {
      try {
        const parts = [];
        for await (const part of req) parts.push(part);
        const input = JSON.parse(Buffer.concat(parts).toString());
        const verb = req.url.slice(1);
        let result = {};
        if (verb === "probe") {
        } else if (store === "runtime") {
          if (verb === "pause") {
            assert.ok(!paused);
            paused = input.id;
          } else {
            assert.equal(verb, "resume");
            assert.ok(!paused || paused === input.id);
            paused = undefined;
          }
        } else {
          assert.equal(paused, input.id);
          if (verb === "inspect")
            result = {
              revision: "0".repeat(64),
              totals: { files: 0, directories: 1, bytes: 0 },
            };
          else if (["capture", "validate", "stage"].includes(verb)) {
            assert.match(input.job, /^job-[0-9]+$/);
            const tree = join(jobs, input.job, "projection", store);
            if (verb === "capture") await mkdir(tree, { mode: 0o700 });
            else assert.deepEqual(await readdir(tree), []);
          } else assert.ok(["abort", "commit"].includes(verb));
        }
        if (hold === verb && store === "content") {
          hold = undefined;
          notify();
          return;
        }
        res.writeHead(200).end(JSON.stringify(result));
      } catch {
        res.writeHead(409).end();
      }
    });
    servers.push(server);
    server.listen(join(directory, "owner.sock"));
    await once(server, "listening");
  }
  return {
    interruptAfterNative(verb) {
      hold = verb;
      return new Promise((resolve, reject) => {
        const limit = setTimeout(
          () =>
            reject(
              new Error(
                "Native owners did not reach the expected " +
                  verb +
                  " boundary.",
              ),
            ),
          12000,
        );
        notify = () => {
          clearTimeout(limit);
          resolve();
        };
      });
    },
    async close() {
      for (const server of servers) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    },
  };
}
