import {
  createServer,
  request,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import {
  mkdir,
  open,
  opendir,
  readdir,
  lstat,
  rename,
  rm,
} from "node:fs/promises";
import { join, dirname } from "node:path";

import {
  ObserveCatalog,
  checkHeader,
  headerLimit,
  pathsFor,
  byteLimit,
  type TelemetryHeader,
} from "./native-catalog.js";
async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}
async function sync(path: string) {
  const f = await open(path, "r");
  try {
    await f.sync();
  } finally {
    await f.close();
  }
}
async function durable(path: string, value: unknown) {
  const f = await open(path, "wx", 0o600);
  try {
    await f.writeFile(JSON.stringify(value));
    await f.sync();
  } finally {
    await f.close();
  }
}
async function headerAt(path: string) {
  const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = await f.stat();
    if (st.size > headerLimit) throw new Error("Oversized telemetry index.");
    const doc: TelemetryHeader = JSON.parse(await f.readFile("utf8"));
    checkHeader(doc);
    return doc;
  } finally {
    await f.close();
  }
}
async function regular(base: string, path: string) {
  let parent = base;
  for (const part of path.split("/").slice(0, -1)) {
    parent = join(parent, part);
    if (!(await lstat(parent)).isDirectory())
      throw new Error("Invalid telemetry storage path.");
  }
  const f = await open(
    join(base, path),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  if (!(await f.stat()).isFile()) {
    await f.close();
    throw new Error("Invalid telemetry file.");
  }
  return f;
}
/** A directory swap is safe only when the native file list accounts for every object it replaces. */
async function checkStoredPaths(root: string, paths: Set<string>) {
  if (!(await exists(root))) {
    if (paths.size) throw new Error("Retained telemetry files are missing.");
    return;
  }
  const dirs = new Set(["default"]);
  for (const path of paths) {
    let parent = dirname(path);
    while (parent !== ".") {
      dirs.add(parent);
      parent = dirname(parent);
    }
  }
  async function walk(prefix: string): Promise<void> {
    const location = join(root, prefix);
    if (!(await lstat(location)).isDirectory())
      throw new Error("Unsupported telemetry directory.");
    for await (const entry of await opendir(location)) {
      const name = prefix ? prefix + "/" + entry.name : entry.name;
      if (entry.isDirectory() && dirs.has(name)) await walk(name);
      else if (!entry.isFile() || !paths.delete(name))
        throw new Error("Unclassified data in retained telemetry storage.");
    }
  }
  await walk("");
  if (paths.size) throw new Error("Retained telemetry files are missing.");
}
async function send(res: ServerResponse, b: Buffer) {
  if (res.destroyed) throw new Error("Closed transfer.");
  if (res.write(b)) return;
  await new Promise<void>((resolve, reject) => {
    function drain() {
      res.off("close", closed);
      resolve();
    }
    function closed() {
      res.off("drain", drain);
      reject(new Error("Closed transfer."));
    }
    res.once("drain", drain);
    res.once("close", closed);
  });
}
class Input {
  private readonly source: AsyncIterator<Buffer>;
  private remaining: Buffer = Buffer.alloc(0);
  constructor(req: IncomingMessage) {
    this.source = req[Symbol.asyncIterator]();
  }
  async part(max: number) {
    while (!this.remaining.length) {
      const next = await this.source.next();
      if (next.done) return Buffer.alloc(0);
      this.remaining = next.value;
    }
    const data = this.remaining.subarray(0, max);
    this.remaining = this.remaining.subarray(data.length);
    return data;
  }
  async fixed(n: number) {
    const parts = [];
    let count = 0;
    while (count < n) {
      const b = await this.part(n - count);
      if (!b.length) throw new Error("Incomplete telemetry transfer.");
      parts.push(b);
      count += b.length;
    }
    return Buffer.concat(parts, n);
  }
}
/** Own only OpenObserve's retained data generation. Authentication, organizations and local
 * server configuration stay in the original SQLite database, under the native service's uid. */
export class RetainedOwner {
  readonly native: string;
  readonly journal: string;
  constructor(
    private readonly root: string,
    private readonly socket: string,
  ) {
    this.native = join(root, "stream", "files");
    this.journal = join(root, ".everything-backup", "decisions");
  }
  async control(verb: string, id: string) {
    return new Promise<void>((resolve, reject) => {
      const q = request(
        {
          socketPath: this.socket,
          path: "/" + verb,
          method: "POST",
          headers: { "x-decision": id },
          timeout: 155000,
        },
        (r) => {
          r.resume();
          r.statusCode === 200
            ? resolve()
            : reject(new Error("Local telemetry writer could not drain."));
        },
      );
      q.once("timeout", () =>
        q.destroy(new Error("Telemetry writer timeout.")),
      );
      q.once("error", reject);
      q.end();
    });
  }
  async snapshot() {
    const catalog = new ObserveCatalog(this.root);
    let doc;
    try {
      doc = catalog.read();
    } finally {
      catalog.close();
    }
    await checkStoredPaths(
      this.native,
      new Set(doc.files.flatMap((r) => pathsFor(r).map(([path]) => path))),
    );
    let total = 0;
    for (const row of doc.files)
      for (const [path, size] of pathsFor(row)) {
        total += size;
        if (total > byteLimit)
          throw new Error("Retained telemetry exceeds 64 GiB.");
        const f = await regular(this.native, path),
          hash = createHash("sha256");
        try {
          if ((await f.stat()).size !== size)
            throw new Error("OpenObserve file-list size differs.");
          for await (const b of f.createReadStream({ autoClose: false }))
            hash.update(b);
        } finally {
          await f.close();
        }
        doc.objects.push({ path, size, sha256: hash.digest("hex") });
      }
    checkHeader(doc);
    return doc;
  }
  async capture(res: ServerResponse) {
    const doc = await this.snapshot(),
      header = Buffer.from(JSON.stringify(doc)),
      prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(header.length);
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length":
        4 + header.length + doc.objects.reduce((n, f) => n + f.size, 0),
    });
    await send(res, prefix);
    await send(res, header);
    for (const obj of doc.objects) {
      const f = await regular(this.native, obj.path);
      try {
        for await (const bytes of f.createReadStream({ autoClose: false }))
          await send(res, bytes as Buffer);
      } finally {
        await f.close();
      }
    }
    res.end();
  }
  async stage(id: string, req: IncomingMessage, prepare: boolean) {
    const reader = new Input(req),
      size = (await reader.fixed(4)).readUInt32BE();
    if (size > headerLimit) throw new Error("Oversized telemetry index.");
    const doc = JSON.parse(
      (await reader.fixed(size)).toString("utf8"),
    ) as TelemetryHeader;
    checkHeader(doc);
    const db = new ObserveCatalog(this.root);
    try {
      db.read();
    } finally {
      db.close();
    }
    const tx = join(this.journal, id);
    if (prepare) {
      await mkdir(this.journal, { recursive: true, mode: 0o700 });
      await mkdir(tx, { mode: 0o700 });
      await mkdir(join(tx, "incoming", "default"), {
        recursive: true,
        mode: 0o700,
      });
    }
    for (const obj of doc.objects) {
      const path = join(tx, "incoming", obj.path);
      if (prepare) await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const f = prepare ? await open(path, "wx", 0o600) : undefined;
      const hash = createHash("sha256");
      let left = obj.size;
      try {
        while (left) {
          const bytes = await reader.part(Math.min(left, 1 << 20));
          if (!bytes.length) throw new Error("Incomplete telemetry object.");
          hash.update(bytes);
          if (f) await f.writeFile(bytes);
          left -= bytes.length;
        }
        if (hash.digest("hex") !== obj.sha256)
          throw new Error("Telemetry object digest differs.");
        await f?.sync();
      } finally {
        await f?.close();
      }
    }
    if ((await reader.part(1)).length)
      throw new Error("Unexpected trailing telemetry data.");
    if (prepare) {
      await durable(join(tx, "before.json"), await this.snapshot());
      await durable(join(tx, "after.json"), doc);
      await syncTree(join(tx, "incoming"));
      await sync(tx);
      await sync(this.journal);
    }
  }
  async resolve(id: string, commit: boolean) {
    const tx = join(this.journal, id),
      active = join(this.native, "default"),
      old = join(tx, "previous"),
      next = join(tx, "incoming", "default");
    if (!commit) {
      if (await exists(tx)) await rm(tx, { recursive: true });
      return;
    }
    if (await exists(join(tx, "applied"))) return;
    const header = await headerAt(join(tx, "after.json"));
    await mkdir(this.native, { recursive: true, mode: 0o700 });
    if (await exists(next)) {
      if (!(await exists(old)) && (await exists(active))) {
        await rename(active, old);
        await sync(tx);
        await sync(this.native);
      }
      await rename(next, active);
      await sync(this.native);
      await sync(dirname(next));
    } else if (!(await exists(active)))
      throw new Error("Missing telemetry generation.");
    const db = new ObserveCatalog(this.root);
    try {
      db.replace(header);
    } finally {
      db.close();
    }
    await durable(join(tx, "applied"), {});
    await sync(tx);
    for (const entry of await readdir(this.journal, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        /^[a-f0-9]{32}$/.test(entry.name) &&
        entry.name !== id &&
        (await exists(join(this.journal, entry.name, "applied")))
      )
        await rm(join(this.journal, entry.name), { recursive: true });
    }
    await sync(this.journal);
  }
  async probe() {
    const stat = await lstat(this.socket);
    if (!stat.isSocket()) throw new Error("Telemetry supervisor unavailable.");
  }
}
async function syncTree(dir: string) {
  for (const d of await readdir(dir, { withFileTypes: true }))
    if (d.isDirectory()) await syncTree(join(dir, d.name));
  await sync(dir);
}
export function observeServer(owner: RetainedOwner, token: string) {
  let busy = false;
  return createServer(
    { requestTimeout: 600000, headersTimeout: 10000, maxHeaderSize: 2048 },
    async (req, res) => {
      const presented = Buffer.from(req.headers.authorization ?? ""),
        expected = Buffer.from("Bearer " + token);
      if (
        token.length !== 64 ||
        presented.length !== expected.length ||
        !timingSafeEqual(presented, expected)
      ) {
        res.writeHead(403).end();
        return;
      }
      if (busy || req.method !== "POST") {
        res.writeHead(409).end();
        return;
      }
      busy = true;
      try {
        const op = req.url?.slice(1),
          id = String(req.headers["x-decision"] ?? "");
        let result: unknown = {};
        if (op === "probe") await owner.probe();
        else {
          if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("Invalid decision.");
          if (op === "pause" || op === "resume") await owner.control(op, id);
          else {
            await owner.control("parked", id);
            if (op === "capture") {
              await owner.capture(res);
              return;
            }
            if (op === "inspect") {
              const d = await owner.snapshot();
              result = {
                revision: createHash("sha256")
                  .update(JSON.stringify(d))
                  .digest("hex"),
                totals: {
                  files: d.objects.length,
                  directories: 1,
                  bytes: d.objects.reduce((v, o) => v + o.size, 0),
                },
              };
            } else if (op === "validate" || op === "stage")
              await owner.stage(id, req, op === "stage");
            else if (op === "commit" || op === "abort")
              await owner.resolve(id, op === "commit");
            else throw new Error("Unknown telemetry command.");
          }
        }
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(result));
      } catch {
        if (res.headersSent) res.destroy();
        else res.writeHead(409).end();
      } finally {
        busy = false;
      }
    },
  );
}
