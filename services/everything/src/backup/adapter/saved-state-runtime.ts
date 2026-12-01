import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

interface Generation {
  process: ChildProcess;
  pid: number;
  exited: Promise<void>;
  removed?: Promise<void>;
}

/** Own the ordinary API's Linux process group. The maintenance listener and Fleet daemon
 * run outside it. A snapshot parks this generation at a bounded interruption point.
 * Replacement always starts with a new process, database pool and Pi session cache. */
export class SavedStateRuntime {
  private generation: Generation | undefined;
  private stopped = true;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly launch: () => ChildProcess,
    private readonly beforeRetire: (child: ChildProcess) => Promise<void>,
  ) {}

  start(): void {
    this.stopped = false;
    if (this.generation || this.timer) return;
    const child = this.launch();
    if (!child.pid) {
      child.on("error", () => {});
      throw new Error("The ordinary application process could not start.");
    }
    const gen: Generation = {
      process: child,
      pid: child.pid,
      exited: new Promise((resolve) => child.once("exit", () => resolve())),
    };
    this.generation = gen;
    // A spontaneous exit must not leave local tools in an old generation alongside its successor.
    void gen.exited.then(async () => {
      if (this.stopped || this.generation !== gen) return;
      try {
        await this.removeGroup(gen);
        if (this.stopped || this.generation !== gen) return;
        this.generation = undefined;
        this.timer = setTimeout(() => {
          this.timer = undefined;
          this.start();
        }, 1000);
      } catch {
        process.exit(1);
      }
    });
  }

  private signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
    try {
      process.kill(-pid, signal);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw e;
    }
  }

  private removeGroup(gen: Generation) {
    gen.removed ??= this.killGroup(gen.pid).catch((error) => {
      delete gen.removed;
      throw error;
    });
    return gen.removed;
  }
  private async killGroup(pid: number) {
    if (!this.signalGroup(pid, "SIGKILL")) return;
    const deadline = Date.now() + 5000;
    while (this.signalGroup(pid, 0)) {
      if (Date.now() >= deadline)
        throw new Error("A previous application writer is still present.");
      await delay(20);
    }
  }

  /** Let short outstanding writes finish. Discard work that outlives the grace period.
   * No process identifier, signal, executable or pathname comes from the archive. */
  async park(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    const gen = this.generation;
    if (!gen) return;
    let failure: unknown;
    if (gen.process.exitCode === null && gen.process.signalCode === null) {
      try {
        await this.beforeRetire(gen.process);
      } catch (e) {
        failure = e;
      }
      gen.process.kill("SIGTERM");
    }
    await Promise.race([gen.exited, delay(1500, undefined, { ref: false })]);
    await this.removeGroup(gen);
    await gen.exited;
    this.generation = undefined;
    if (failure) throw failure;
  }
}

/** Set a distinct process group for this trusted executable and all stock local utility
 * children. The container's tini reaps orphan children when forced interruption is needed. */
export function ordinaryApplication(): ChildProcess {
  const env: NodeJS.ProcessEnv = { ...process.env, BACKUP_SUPERVISED: "1" };
  // Only the maintenance process serves and owns these capabilities.
  delete env.BACKUP_WORKSPACE_CONTROL;
  delete env.BACKUP_FLEET_CONTROL;
  delete env.BACKUP_OPERATOR_SUBJECT;
  delete env.BACKUP_SOCKET;
  return spawn(
    process.execPath,
    [
      "--import",
      "./build/telemetry/bootstrap/instrumentation.js",
      "build/application/bootstrap/main.js",
    ],
    {
      detached: true,
      stdio: ["inherit", "inherit", "inherit", "ipc"],
      env,
    },
  );
}
