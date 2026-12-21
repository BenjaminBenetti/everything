import { constants } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  open,
  opendir,
  rename,
  rm,
  unlink,
} from "node:fs/promises";
import { basename, join } from "node:path";
import type { FleetHome } from "../../fleet/model/fleet-home.js";
import { checkFleetTransaction, localFleetPath } from "../model/fleet-files.js";
import {
  fleetMount,
  fleetNames,
  readFleetDocument,
  receiveFleet,
  syncFleetDirectory,
} from "./fleet-files.js";

const phases = [
  "copying",
  "ready",
  "retiring",
  "installing",
  "installed",
] as const;
type Phase = (typeof phases)[number];
interface Plan {
  id: string;
  phase: Phase;
}

/** Even a broken link occupies a name. Never replace a conflicting entry. */
async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * The private decision and both generations live beside .fleet on the same PVC. Keep the root
 * and its lock inodes in place. Only the coordinator's durable commit may move live contents.
 * A restart must finish the recorded phase before admitting any writer.
 */
export class FleetReplacement {
  private readonly journal: string;
  private readonly previous: string;
  private readonly next: string;

  constructor(private readonly home: FleetHome) {
    this.journal = join(home.directory, ".everything-fleet-decision");
    this.previous = join(home.directory, ".everything-fleet-previous");
    this.next = join(home.directory, ".everything-fleet-next");
  }

  // ===========================================
  // Durable generation changes
  // ===========================================

  /** A missing decision means the live directory is complete, including after a lost reply. */
  async pending(): Promise<Plan | undefined> {
    try {
      const plan = (await readFleetDocument(this.journal, 256)) as Plan;
      checkFleetTransaction(plan.id);
      if (!phases.includes(plan.phase))
        throw new Error("Invalid Fleet decision.");
      return plan;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  /** Persist the next step before the first rename it authorizes. */
  private async record(id: string, phase: Phase) {
    const path = this.journal + ".tmp";
    await rm(path, { force: true });
    try {
      const file = await open(path, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify({ id, phase }));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(path, this.journal);
      await syncFleetDirectory(this.home.directory);
      return phase;
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
  }

  /** A successful vote has a fully synced candidate. Nothing from it is live yet. */
  async stage(id: string, input: AsyncIterable<Buffer>) {
    checkFleetTransaction(id);
    if (await this.pending()) throw new Error("Unresolved Fleet replacement.");
    if ((await exists(this.previous)) || (await exists(this.next)))
      throw new Error("Unexpected Fleet staging directory.");
    if (
      (await fleetMount(this.home.directory)) !==
      (await fleetMount(this.home.state))
    )
      throw new Error("Fleet replacement requires a single volume.");
    try {
      await this.record(id, "copying");
      await mkdir(this.previous, { mode: 0o700 });
      await receiveFleet(input, this.next);
      await this.retainedDirectories();
      await this.record(id, "ready");
    } catch (error) {
      await this.resolve(id, false);
      throw error;
    }
  }

  /**
   * The frozen traversal already bounded and checked the live tree. Keep every ancestor of a
   * local item in place, including a nested socket. Reject conflicts before the commit vote.
   * Recompute this set during retirement so no pathname needs to be stored in the journal.
   */
  private async retainedDirectories() {
    if (!(await lstat(this.next)).isDirectory())
      throw new Error("Invalid Fleet candidate.");
    const retained = new Set<string>();
    const visit = async (parent: string) => {
      const dir = join(this.home.state, parent);
      if (!(await lstat(dir)).isDirectory())
        throw new Error("Invalid Fleet directory.");
      await access(dir, constants.W_OK);
      for await (const entry of await opendir(dir)) {
        const name = join(parent, entry.name);
        if (Buffer.byteLength(join(this.previous, name)) >= 4096)
          throw new Error("Fleet path too long for safe retirement.");
        if (entry.isSocket() || localFleetPath(parent, entry.name)) {
          if (await exists(join(this.next, name)))
            throw new Error("Reserved Fleet path.");
          retained.add(parent);
        } else if (entry.isDirectory()) {
          await visit(name);
          if (retained.has(name)) retained.add(parent);
        }
      }
    };
    await visit("");
    return retained;
  }

  /** Rename entire subtrees except where a local file has to remain in place. */
  private async move(
    from: string,
    to: string,
    retained?: Set<string>,
    parent = "",
  ) {
    for (const path of [from, to])
      if (!(await lstat(path)).isDirectory())
        throw new Error("Invalid Fleet generation.");
    for (const relative of await fleetNames(from, !!retained, parent)) {
      const name = basename(relative);
      const source = join(from, name),
        target = join(to, name);
      const occupied = await exists(target);
      if (retained?.has(relative) || (!retained && occupied)) {
        if (!occupied) await mkdir(target, { mode: 0o700 });
        await this.move(source, target, retained, relative);
      } else {
        if (occupied) throw new Error("Overlapping Fleet generations.");
        await rename(source, target);
      }
    }
    await syncFleetDirectory(to);
    await syncFleetDirectory(from);
  }

  /** Repeated decisions are safe even if the previous process died between any two moves. */
  async resolve(id: string, commit: boolean) {
    checkFleetTransaction(id);
    const plan = await this.pending();
    if (!plan) return;
    if (plan.id !== id) throw new Error("Unexpected Fleet decision.");
    // A previous phase rename may have succeeded just before a directory sync failed.
    await syncFleetDirectory(this.home.directory);
    let phase = plan.phase;
    if (commit) {
      if (phase === "ready") phase = await this.record(id, "retiring");
      if (phase === "retiring") {
        await this.move(
          this.home.state,
          this.previous,
          await this.retainedDirectories(),
        );
        phase = await this.record(id, "installing");
      }
      if (phase === "installing") {
        await this.move(this.next, this.home.state);
        phase = await this.record(id, "installed");
      }
      if (phase !== "installed") throw new Error("Incomplete Fleet stage.");
    } else if (phase !== "copying" && phase !== "ready") {
      throw new Error("Fleet installation was already committed.");
    }
    await rm(this.next, { recursive: true, force: true });
    await rm(this.previous, { recursive: true, force: true });
    await rm(this.journal + ".tmp", { force: true });
    await syncFleetDirectory(this.home.directory);
    await unlink(this.journal);
    await syncFleetDirectory(this.home.directory);
  }
}
