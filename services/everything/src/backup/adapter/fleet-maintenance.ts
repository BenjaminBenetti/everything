import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import { lstat, mkdir, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import AsyncLock from "async-lock";
import type { FleetHome } from "../../fleet/model/fleet-home.js";
import type { FleetHost } from "../../fleet/service/fleet-host.js";
import { checkFleetTransaction } from "../model/fleet-files.js";
import { fleetFiles, inspectFleet } from "./fleet-files.js";
import { FleetReplacement } from "./fleet-replacement.js";

// ===========================================
// Native writer locks
// ===========================================

type LockName = "spawn.lock" | "server.lock";

/** A lock on an unlinked or substituted inode does not fence a new client. */
async function checkLock(state: string, name: LockName, held: FileHandle) {
  const info = await held.stat();
  if (!info.isFile() || info.nlink !== 1 || !(await lstat(state)).isDirectory())
    throw new Error("Unsafe Fleet lock.");
  const current = await lstat(join(state, name));
  if (info.dev !== current.dev || info.ino !== current.ino)
    throw new Error("The Fleet lock changed.");
}

/**
 * The pinned client flocks spawn.lock before autostart. The server flocks server.lock for its
 * lifetime. util-linux locks a duplicate of our open file description, so closing our descriptor
 * releases the lock even on a host crash. Neither a PID nor an executable comes from disk state.
 */
async function lock(state: string, name: LockName) {
  const dir = await open(
    state,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
  );
  let file;
  try {
    file = await open(
      join("/proc/self/fd", String(dir.fd), name),
      constants.O_RDWR |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
  } finally {
    await dir.close();
  }
  try {
    await checkLock(state, name, file);
    const child = spawn("/usr/bin/flock", ["--exclusive", "--wait", "5", "3"], {
      env: {},
      stdio: ["ignore", "ignore", "ignore", file.fd],
    });
    const [code] = await once(child, "exit");
    if (code !== 0) throw new Error("Another Fleet writer is still active.");
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

/**
 * One enrolled container owns the daemon across ordinary application generations. Drain startup
 * and the restart loop before accessing its files. Recreate both with the destination's original
 * startup settings after each copy, without depending on a healthy daemon or an RPC response.
 */
export class FleetMaintenance {
  private readonly transitions = new AsyncLock();
  private readonly replacement: FleetReplacement;
  private host: Pick<FleetHost, "start" | "close"> | undefined;
  private spawnLock: FileHandle | undefined;
  private serverLock: FileHandle | undefined;
  private inspected: { id: string; revision: string } | undefined;
  private closing = false;

  constructor(
    private readonly home: FleetHome,
    private readonly create: () => Pick<FleetHost, "start" | "close">,
  ) {
    this.replacement = new FleetReplacement(home);
  }

  // ===========================================
  // Startup and shutdown
  // ===========================================

  /** Keep the supervisor the sole starter even if a CLI races a crash or a startup retry. */
  open() {
    return this.transitions.acquire("fleet", async () => {
      if (this.closing || this.spawnLock)
        throw new Error("Fleet host already opened.");
      await mkdir(this.home.state, { recursive: true, mode: 0o700 });
      if (!(await lstat(this.home.state)).isDirectory())
        throw new Error("Invalid Fleet directory.");
      this.spawnLock = await lock(this.home.state, "spawn.lock");
      try {
        if (await this.replacement.pending()) await this.stop();
        else await this.restart();
      } catch (error) {
        await this.serverLock?.close();
        this.serverLock = undefined;
        await this.spawnLock.close();
        this.spawnLock = undefined;
        throw error;
      }
    });
  }

  /** Verify both locks again after waiting for exit or for the coordinator's decision. */
  private async checkStopped() {
    if (!this.spawnLock || !this.serverLock || this.host)
      throw new Error("Fleet writer still active.");
    await checkLock(this.home.state, "spawn.lock", this.spawnLock);
    await checkLock(this.home.state, "server.lock", this.serverLock);
  }

  /** Wait for real exit, then independently exclude an unexpected server before copying. */
  private async stop() {
    if (!this.spawnLock) throw new Error("Missing Fleet client lock.");
    await checkLock(this.home.state, "spawn.lock", this.spawnLock);
    await this.host?.close();
    this.host = undefined;
    this.serverLock ??= await lock(this.home.state, "server.lock");
    await this.checkStopped();
  }

  /** Run the same installation, destination configuration and retry path as on first startup. */
  private async restart() {
    if (this.closing || this.host) return;
    await this.serverLock?.close();
    this.serverLock = undefined;
    if (this.closing) return;
    this.host = this.create();
    this.host.start();
  }

  /** Stop admitting work immediately. Keep the native fence until ordinary clients have drained. */
  async close(drained?: Promise<unknown>) {
    this.closing = true;
    try {
      await drained;
    } finally {
      await this.transitions.acquire("fleet", async () => {
        await this.host?.close();
        await this.serverLock?.close();
        await this.spawnLock?.close();
        this.host = this.serverLock = this.spawnLock = undefined;
      });
    }
  }

  // ===========================================
  // Storage owner operations
  // ===========================================

  /** Check only the local holder. Even an installer in backoff is available for file backup. */
  probe() {
    if (!this.spawnLock || this.closing || this.serverLock)
      throw new Error("Fleet storage is held.");
  }

  /** Read the portable bytes for review and again on confirmation, leaving fleetd running. */
  inspect(id: string) {
    return this.transitions.acquire("fleet", async () => {
      checkFleetTransaction(id);
      this.probe();
      const review = await inspectFleet(this.home.state, true);
      this.inspected = { id, revision: review.revision };
      return review;
    });
  }

  /** Restart as soon as the last byte has left the live folder, including after a failed read. */
  capture(send: (files: AsyncIterable<Buffer>) => Promise<void>) {
    return this.transitions.acquire("fleet", async () => {
      this.probe();
      try {
        await this.stop();
        await send(fleetFiles(this.home.state, true));
      } finally {
        await this.restart();
      }
    });
  }

  /** Close the last review-to-stage race under the actual writer lock. Stay off until decision. */
  stage(id: string, input: AsyncIterable<Buffer>) {
    return this.transitions.acquire("fleet", async () => {
      this.probe();
      const review = this.inspected;
      if (review?.id !== id) throw new Error("Missing Fleet inspection.");
      this.inspected = undefined;
      try {
        await this.stop();
        const frozen = await inspectFleet(this.home.state, true);
        if (review.revision !== frozen.revision)
          throw new Error("Fleet files changed after review.");
        await this.replacement.stage(id, input);
      } catch (error) {
        // A failed rollback still needs coordinator recovery. Never reopen that generation.
        if (!(await this.replacement.pending())) await this.restart();
        throw error;
      }
    });
  }

  /** The coordinator can repeat the same decision after a lost response or a container restart. */
  resolve(id: string, commit: boolean) {
    return this.transitions.acquire("fleet", async () => {
      checkFleetTransaction(id);
      if (this.closing || !this.spawnLock)
        throw new Error("Fleet host closed.");
      if (await this.replacement.pending()) {
        await this.checkStopped();
        await this.replacement.resolve(id, commit);
      }
      await this.restart();
    });
  }
}
