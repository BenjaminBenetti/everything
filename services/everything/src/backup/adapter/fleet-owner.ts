import { createHash } from "node:crypto";
import { open, mkdir, unlink, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { constants } from "node:fs";
import type { OwnerTransfer } from "@everything/persistence/backup-owner";
import type { FleetControl } from "./fleet-control.js";
import { checkDefinitions, fleetLimit } from "../model/fleet-definitions.js";
async function read(path: string) {
  const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = await f.stat();
    if (!st.isFile() || st.size > fleetLimit)
      throw new Error("Unsupported Fleet document.");
    const data = JSON.parse(await f.readFile("utf8"));
    checkDefinitions(data);
    return data;
  } finally {
    await f.close();
  }
}
async function write(path: string, document: unknown) {
  const f = await open(path, "wx", 0o600);
  try {
    await f.writeFile(JSON.stringify(document));
    await f.sync();
  } finally {
    await f.close();
  }
}
async function sync(dir: string) {
  const f = await open(dir, "r");
  try {
    await f.sync();
  } finally {
    await f.close();
  }
}
/** The saved incoming definitions are replayed only after the coordinator's durable decision.
 * Staging leaves the current daemon untouched; recovery can repeat a partially applied plan. */
export class FleetOwner implements OwnerTransfer {
  constructor(
    private readonly control: FleetControl,
    private readonly journal: string,
  ) {}
  async inspect() {
    const bytes = JSON.stringify(await this.control.snapshot());
    return {
      revision: createHash("sha256").update(bytes).digest("hex"),
      totals: { files: 1, directories: 1, bytes: Buffer.byteLength(bytes) },
    };
  }
  async capture(dir: string) {
    const doc = await this.control.snapshot();
    await mkdir(dir, { mode: 0o700 });
    await write(join(dir, "definitions.json"), doc);
  }
  async stage(dir: string, decision: { validate: true } | { id: string }) {
    if ((await readdir(dir)).join() !== "definitions.json")
      throw new Error("Unknown Fleet contents.");
    const doc = await read(join(dir, "definitions.json"));
    await this.control.call("check", doc);
    if ("id" in decision) {
      await mkdir(this.journal, { recursive: true, mode: 0o700 });
      const path = join(this.journal, decision.id);
      await write(path + ".tmp", doc);
      await rename(path + ".tmp", path);
      await sync(this.journal);
    }
    return undefined;
  }
  async resolve(id: string, commit: boolean) {
    const path = join(this.journal, id);
    let doc;
    try {
      doc = await read(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    if (commit) await this.control.call("replace", doc);
    await unlink(path);
    await sync(this.journal);
  }
}
