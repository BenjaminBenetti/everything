import { createServer, request, type IncomingMessage } from "node:http";
import { mkdir, lstat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import {
  checkDefinitions,
  fleetLimit,
  type FleetDefinitions,
} from "../model/fleet-definitions.js";
import type { FleetDefinitionsService } from "./fleet-definitions.js";
async function read(message: IncomingMessage) {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of message) {
    size += part.length;
    if (size > fleetLimit) throw new Error("Fleet definitions exceed 1 MiB.");
    parts.push(part);
  }
  return parts.length
    ? JSON.parse(Buffer.concat(parts).toString("utf8"))
    : undefined;
}
/** Publish three typed operations to the backup catalog on a private, two-container volume.
 * Only the existing Fleet host has the daemon socket. The helper cannot invoke daemon RPCs. */
export async function serveFleetControl(
  path: string,
  service: FleetDefinitionsService,
) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    if (!(await lstat(path)).isSocket())
      throw new Error("Invalid Fleet control socket.");
    await unlink(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  let busy = false;
  const server = createServer(
    { requestTimeout: 15000, maxHeaderSize: 2048 },
    async (req, res) => {
      if (busy || req.method !== "POST") {
        res.writeHead(409).end();
        return;
      }
      busy = true;
      try {
        const input = await read(req);
        let output: unknown = {};
        if (req.url === "/snapshot" && input === undefined)
          output = await service.snapshot();
        else if (req.url === "/check" || req.url === "/replace")
          await service.reconcile(input, req.url === "/replace");
        else throw new Error("Unknown Fleet operation.");
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify(output));
      } catch {
        res.writeHead(409).end();
      } finally {
        busy = false;
      }
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  return server;
}
export class FleetControl {
  constructor(private readonly socketPath: string) {}
  async call(verb: "snapshot" | "check" | "replace", data?: FleetDefinitions) {
    return new Promise<unknown>((resolve, reject) => {
      const req = request(
        {
          socketPath: this.socketPath,
          path: "/" + verb,
          method: "POST",
          timeout: 60000,
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            reject(new Error("Fleet definitions require review."));
            return;
          }
          read(res).then(resolve, reject);
        },
      );
      req.once("error", reject);
      req.once("timeout", () =>
        req.destroy(new Error("Fleet control timed out.")),
      );
      req.end(data ? JSON.stringify(data) : undefined);
    });
  }
  async snapshot() {
    const doc = await this.call("snapshot");
    checkDefinitions(doc);
    return doc;
  }
}
