import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

/** The combined fixture has no live Pi or Fleet scheduler. Only their outstanding release-wide
 * admission contract is modeled here. Every archive section has its own production storage owner. */
export async function fixtureRuntimeFence(root) {
  const dir = join(root, "owners", "runtime", "private");
  await mkdir(dir, { recursive: true });
  let held;
  const server = createServer(async (req, res) => {
    try {
      const parts = [];
      for await (const b of req) parts.push(b);
      const input = JSON.parse(Buffer.concat(parts));
      switch (req.url) {
        case "/probe":
          break;
        case "/pause":
          assert.ok(!held || held === input.id);
          held = input.id;
          break;
        case "/resume":
          assert.ok(!held || held === input.id);
          held = undefined;
          break;
        default:
          throw Error("Unknown fixture request.");
      }
      res.setHeader("Content-Type", "application/json");
      res.end("{}");
    } catch {
      res.writeHead(409).end();
    }
  });
  server.listen(join(dir, "owner.sock"));
  await once(server, "listening");
  return () => new Promise((r) => server.close(r));
}
