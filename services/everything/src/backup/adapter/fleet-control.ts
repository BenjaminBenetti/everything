import { createServer, request, type IncomingMessage } from "node:http";
import { mkdir, lstat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  fleetLimit,
  type FleetDefinitions,
} from "../model/fleet-definitions.js";
import type { FleetDefinitionsService } from "./fleet-definitions.js";
import { fleetFiles, receiveFleet } from "./fleet-files.js";
import type { FleetMaintenance } from "./fleet-maintenance.js";
import type { WorkspaceWriterGate } from "./workspace-writers.js";

const transferTimeout = 10 * 60_000;
const operation =
  /^\/(inspect|capture|stage|commit|abort|replace)\/([a-f0-9]{32})$/;

/** Only control replies and legacy documents are JSON. File contents are always streamed. */
async function read(message: IncomingMessage, limit: number) {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of message) {
    size += part.length;
    if (size > limit) throw new Error("Oversized Fleet message.");
    parts.push(part);
  }
  return size ? JSON.parse(Buffer.concat(parts).toString("utf8")) : undefined;
}

// ===========================================
// Saved-state host
// ===========================================

/**
 * Only the existing host and backup catalog mount the private socket. No caller chooses a
 * filesystem root, daemon method, command or network address. A matching durable writer hold
 * is required before a capture or replacement, including a legacy replacement.
 */
export async function serveFleetControl(
  path: string,
  fleet: FleetMaintenance,
  writers: Pick<WorkspaceWriterGate, "duringHold">,
  legacy: () => Pick<FleetDefinitionsService, "reconcile">,
) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    if (!(await lstat(path)).isSocket())
      throw new Error("Invalid Fleet control socket.");
    await unlink(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const server = createServer(
    {
      requestTimeout: transferTimeout,
      headersTimeout: 10000,
      maxHeaderSize: 2048,
    },
    async (req, res) => {
      // Also bound a client which stops reading a capture after its request is complete.
      const timeout = setTimeout(() => res.destroy(), transferTimeout);
      try {
        if (req.method !== "POST") throw new Error("Invalid Fleet request.");
        const [, verb, id] = operation.exec(req.url ?? "") ?? [];
        let output: unknown = {};
        if (req.url === "/probe") {
          await read(req, 0);
          fleet.probe();
        } else if (req.url === "/check") {
          fleet.probe();
          await legacy().reconcile(await read(req, fleetLimit), false);
        } else if (id) {
          const input =
            verb === "stage"
              ? req
              : await read(req, verb === "replace" ? fleetLimit : 0);
          await writers.duringHold(id, async () => {
            if (res.destroyed) throw new Error("Fleet caller disconnected.");
            switch (verb) {
              case "inspect":
                output = await fleet.inspect(id);
                break;
              case "capture":
                res.setHeader("Content-Type", "application/octet-stream");
                await fleet.capture((files) =>
                  pipeline(files, res, { end: false }),
                );
                break;
              case "stage":
                await fleet.stage(id, req);
                break;
              case "commit":
              case "abort":
                await fleet.resolve(id, verb === "commit");
                break;
              case "replace":
                fleet.probe();
                await legacy().reconcile(input, true);
                break;
              default:
                throw new Error("Unknown Fleet operation.");
            }
          });
          if (verb === "capture") {
            res.end();
            return;
          }
        } else throw new Error("Unknown Fleet request.");
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify(output));
      } catch {
        if (res.headersSent) res.destroy();
        else res.writeHead(409).end();
      } finally {
        clearTimeout(timeout);
      }
    },
  );
  server.maxConnections = 8;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  return server;
}

// ===========================================
// Private catalog client
// ===========================================

/** The catalog alone knows the job directory. The host sees only a transaction and file bytes. */
export class FleetControl {
  constructor(private readonly socketPath: string) {}

  private async exchange(
    path: string,
    options: {
      doc?: FleetDefinitions;
      source?: string;
      target?: string;
    } = {},
  ) {
    const req = request({
      socketPath: this.socketPath,
      path,
      method: "POST",
      agent: false,
      signal: AbortSignal.timeout(transferTimeout),
    });
    const reply = new Promise<unknown>((resolve, reject) => {
      req.once("error", reject);
      req.once("response", (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error("Fleet file transfer failed."));
          return;
        }
        if (options.target) {
          if (res.headers["content-type"] !== "application/octet-stream") {
            res.destroy();
            reject(new Error("Invalid Fleet transfer response."));
            return;
          }
          receiveFleet(res, options.target).then(resolve, reject);
        } else read(res, 4096).then(resolve, reject);
      });
    });
    try {
      if (options.source) {
        const [result] = await Promise.all([
          reply,
          pipeline(fleetFiles(options.source, false), req),
        ]);
        return result;
      }
      req.end(options.doc && JSON.stringify(options.doc));
      return await reply;
    } finally {
      req.destroy();
    }
  }

  probe() {
    return this.exchange("/probe");
  }
  inspect(id: string) {
    return this.exchange("/inspect/" + id);
  }
  capture(id: string, target: string) {
    return this.exchange("/capture/" + id, { target });
  }
  stage(id: string, source: string) {
    return this.exchange("/stage/" + id, { source });
  }
  resolve(id: string, commit: boolean) {
    return this.exchange((commit ? "/commit/" : "/abort/") + id);
  }

  /** Only old, strictly validated definitions.json archives use the pinned RPC bridge. */
  legacy(doc: FleetDefinitions, id?: string) {
    return this.exchange(id ? "/replace/" + id : "/check", { doc });
  }
}
