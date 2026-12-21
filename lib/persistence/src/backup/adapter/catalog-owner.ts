export {
  resolvePrepared,
  transactionVote,
} from "../service/prepared-transaction.js";
import { createServer } from "node:http";
import { lstat, mkdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DataSource } from "typeorm";
export interface OwnerTransfer {
  /** Report the owner's revision; `id` is the transaction the coordinator holds the installation for. */
  inspect(id?: string): Promise<unknown>;
  /** Bind the file capture to the same installation hold as the coordinator. */
  capture(directory: string, id: string): Promise<void>;
  stage(
    directory: string,
    decision: { validate: true } | { id: string },
  ): Promise<string | undefined>;
  resolve(id: string, commit: boolean, vote?: string): Promise<void>;
}

export interface CatalogOwner {
  store:
    | "everything"
    | "artifacts"
    | "app-databases"
    | "credentials"
    | "fleet-definitions"
    | "realm";
  db: DataSource;
  probe?: () => Promise<void>;
  /** Only capture and import pass the recovery key. Other operations never open credentials. */
  catalog(
    operation: string,
    key?: string,
    localSession?: string,
  ): OwnerTransfer;
}

/** Start one chart-owned Unix endpoint. Only this container and the backup coordinator mount its
 * private socket directory. The API, app pods and model cannot select an owner, path or SQL. */
export async function serveCatalogOwner(
  owner: CatalogOwner,
  sockets: string,
  jobs: string,
) {
  const socket = join(sockets, owner.store, "private", "owner.sock");
  await mkdir(dirname(socket), { mode: 0o700, recursive: true });
  try {
    if (!(await lstat(socket)).isSocket())
      throw new Error("Unexpected socket path.");
    await unlink(socket);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let busy = false;
  const server = createServer(
    { requestTimeout: 15000, headersTimeout: 10000, maxHeaderSize: 2048 },
    async (req, res) => {
      if (busy || req.method !== "POST") {
        res.writeHead(409).end();
        return;
      }
      busy = true;
      try {
        const parts: Buffer[] = [];
        let size = 0;
        for await (const part of req) {
          size += part.length;
          if (size > 1024) throw new Error("Oversized command.");
          parts.push(part);
        }
        const input = JSON.parse(Buffer.concat(parts).toString("utf8"));
        const op = req.url?.slice(1);
        let result: unknown = {};
        if (op === "probe" && owner.probe) await owner.probe();
        else if (op === "probe") {
          const [row] = await owner.db.query(
            "SELECT current_database() AS db, current_user AS owner, current_setting('max_prepared_transactions')::int AS slots",
          );
          const name =
            owner.store === "app-databases"
              ? "artifact_data"
              : owner.store === "artifacts"
                ? "artifact"
                : "everything";
          if (
            row.slots < 3 ||
            row.db !== name ||
            row.owner !== (name === "artifact_data" ? "artifact" : name)
          )
            throw new Error("Database binding unavailable.");
        } else if (
          op &&
          typeof input.id === "string" &&
          /^[0-9a-f]{32}$/.test(input.id)
        ) {
          const localSession =
            owner.store === "everything" && op === "stage"
              ? input.session
              : undefined;
          if (
            localSession !== undefined &&
            (typeof localSession !== "string" ||
              !/^[a-f0-9]{64}$/.test(localSession))
          )
            throw new Error("Invalid local session binding.");
          const catalog = owner.catalog(op, input.key, localSession);
          if (op === "commit" || op === "abort")
            await catalog.resolve(input.id, op === "commit", input.vote);
          else if (op === "inspect") result = await catalog.inspect(input.id);
          else {
            if (
              typeof input.job !== "string" ||
              !/^job-[0-9]+$/.test(input.job)
            )
              throw new Error("Invalid job.");
            const directory = join(jobs, input.job, "projection", owner.store);
            if (op === "capture") await catalog.capture(directory, input.id);
            else if (op === "validate")
              await catalog.stage(directory, { validate: true });
            else if (op === "stage")
              result = {
                vote: await catalog.stage(directory, { id: input.id }),
              };
            else throw new Error("Unknown operation.");
          }
        } else throw new Error("Invalid owner command.");
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify(result));
      } catch {
        res.writeHead(409).end();
      } finally {
        busy = false;
      }
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  return server;
}
