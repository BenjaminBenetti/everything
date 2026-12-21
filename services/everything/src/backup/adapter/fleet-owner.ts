import {
  lstat,
  mkdir,
  open,
  opendir,
  rename,
  rm,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import type { OwnerTransfer } from "@everything/persistence/backup-owner";
import { checkDefinitions, fleetLimit } from "../model/fleet-definitions.js";
import { checkFleetTransaction } from "../model/fleet-files.js";
import type { FleetControl } from "./fleet-control.js";
import {
  createFleetDirectory,
  inspectFleet,
  readFleetDocument,
  syncFleetDirectory,
} from "./fleet-files.js";

// ===========================================
// Old single-document archives and decisions
// ===========================================

/** Never interpret an arbitrary JSON file inside .fleet as an instruction to the legacy bridge. */
async function readLegacy(path: string) {
  const data = await readFleetDocument(path, fleetLimit);
  checkDefinitions(data);
  return data;
}

/** Accept precisely the old document or the new directory, never a mixture. */
async function member(dir: string) {
  if (!(await lstat(dir)).isDirectory())
    throw new Error("Invalid Fleet projection.");
  const entries = await opendir(dir);
  try {
    const first = await entries.read();
    if (!first || (await entries.read()))
      throw new Error("Unknown Fleet contents.");
    if (first.name === ".fleet" && first.isDirectory()) return first.name;
    if (first.name === "definitions.json" && first.isFile()) return first.name;
    throw new Error("Unknown Fleet contents.");
  } finally {
    await entries.close();
  }
}

// ===========================================
// Release storage owner
// ===========================================

/** Keep the archive store name stable. The private catalog never mounts Fleet's home. */
export class FleetOwner implements OwnerTransfer {
  constructor(
    private readonly control: FleetControl,
    private readonly journal: string,
  ) {}

  async inspect(id?: string) {
    checkFleetTransaction(id);
    return this.control.inspect(id);
  }

  async capture(dir: string, id: string) {
    checkFleetTransaction(id);
    await createFleetDirectory(dir);
    try {
      await this.control.capture(id, join(dir, ".fleet"));
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  /** Preview is entirely read-only. Only activation streams a candidate to the stopped host. */
  async stage(dir: string, decision: { validate: true } | { id: string }) {
    if ("id" in decision) checkFleetTransaction(decision.id);
    const name = await member(dir);
    const path = join(dir, name);
    if (name === ".fleet") {
      if ("id" in decision) await this.control.stage(decision.id, path);
      else await inspectFleet(path, false);
    } else {
      const doc = await readLegacy(path);
      await this.control.legacy(doc);
      if ("id" in decision) {
        await mkdir(this.journal, { recursive: true, mode: 0o700 });
        const target = join(this.journal, decision.id);
        const file = await open(target + ".tmp", "wx", 0o600);
        try {
          await file.writeFile(JSON.stringify(doc));
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(target + ".tmp", target);
        await syncFleetDirectory(this.journal);
      }
    }
    return undefined;
  }

  /** Existing on-disk legacy decisions remain replayable across upgrades. */
  async resolve(id: string, commit: boolean) {
    checkFleetTransaction(id);
    const path = join(this.journal, id);
    let doc;
    try {
      doc = await readLegacy(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (!commit) await rm(path + ".tmp", { force: true });
      await this.control.resolve(id, commit);
      return;
    }
    if (commit) await this.control.legacy(doc, id);
    await unlink(path);
    await syncFleetDirectory(this.journal);
  }
}
