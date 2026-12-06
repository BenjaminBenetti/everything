import AsyncLock from "async-lock";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { txPattern } from "../model/disk-binding.js";

export interface WorkloadRef {
  kind: "deployment" | "statefulset";
  app: string;
  uid: string;
  replicas: number;
}
export interface AppWriters {
  inventory(): Promise<WorkloadRef[]>;
  pause(set: WorkloadRef[]): Promise<void>;
  resume(set: WorkloadRef[], replaced: boolean): Promise<void>;
  cleanReaders(id: string): Promise<void>;
}
interface Saved {
  id: string;
  phase: "closing" | "planned" | "paused";
  workloads: WorkloadRef[];
}

/** Release-local admission and drain. Persist the fence before changing any workload. New HTTP
 * requests and timer callbacks share this gate; its control routes stay reachable on the private port.
 * An app WebSocket stays admitted while open, so drain listeners close them when maintenance begins. */
export class AppWriterGate {
  private state: Saved | undefined;
  private active = 0;
  private readonly lock = new AsyncLock();
  private readonly drains = new Set<() => void>();
  constructor(
    private readonly dir: string,
    private readonly writers: AppWriters,
  ) {}
  private async sync() {
    const f = await open(this.dir, "r");
    try {
      await f.sync();
    } finally {
      await f.close();
    }
  }
  async initialize() {
    await mkdir(this.dir, { mode: 0o700, recursive: true });
    try {
      this.state = JSON.parse(await readFile(join(this.dir, "fence"), "utf8"));
      if (
        !this.state ||
        !txPattern.test(this.state.id) ||
        !["closing", "planned", "paused"].includes(this.state.phase) ||
        !Array.isArray(this.state.workloads)
      )
        throw new Error("Invalid local app maintenance record.");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  private async record(next: Saved) {
    this.state = next;
    const path = join(this.dir, "fence");
    const f = await open(path + ".tmp", "w", 0o600);
    try {
      await f.writeFile(JSON.stringify(next));
      await f.sync();
    } finally {
      await f.close();
    }
    await rename(path + ".tmp", path);
    await this.sync();
  }
  get inMaintenance() {
    return this.state !== undefined;
  }
  held(id: string) {
    return this.state?.id === id && this.state.phase === "paused";
  }
  admit(): null | (() => void) {
    if (this.state) return null;
    this.active++;
    let done = false;
    return () => {
      if (!done) {
        done = true;
        this.active--;
      }
    };
  }
  /** Call `listener` each time maintenance starts draining admitted work; returns its removal. */
  onDrain(listener: () => void) {
    this.drains.add(listener);
    return () => {
      this.drains.delete(listener);
    };
  }
  async periodic(work: () => Promise<void>) {
    const leave = this.admit();
    if (!leave) return;
    try {
      await work();
    } finally {
      leave();
    }
  }
  register(app: FastifyInstance, internal: boolean) {
    // An aborted download has finished streaming, but its handler may still be cleaning up.
    // Wait for both; a request disconnected during validation must never start new app work.
    const admitted = new WeakMap<
      FastifyRequest,
      { closed: boolean; working: boolean; leave: () => void }
    >();
    app.addHook("onRoute", (route) => {
      const handle = route.handler;
      route.handler = async function (req, reply) {
        const state = admitted.get(req);
        if (!state) return handle.call(this, req, reply);
        if (state.closed) return reply;
        state.working = true;
        try {
          return await handle.call(this, req, reply);
        } finally {
          state.working = false;
          if (state.closed) state.leave();
        }
      };
    });
    // Route patterns are registered by the service; user-selected URLs cannot reach the control scope.
    app.addHook("onRequest", async (req, reply) => {
      const pattern = req.routeOptions.url ?? "";
      if (
        internal &&
        (pattern.startsWith("/internal/backup/v1/") ||
          // Read-only: scoped app clients keep working like mapped ones while storage is held.
          pattern === "/internal/v1/app-clients/resolution" ||
          pattern === "/health/live" ||
          pattern === "/health/ready")
      )
        return;
      const leave = this.admit();
      if (!leave)
        return reply.code(503).send({
          message:
            "App storage is being backed up or restored. Try again shortly.",
        });
      const state = { closed: false, working: false, leave };
      admitted.set(req, state);
      const ended = () => {
        state.closed = true;
        if (!state.working) leave();
      };
      reply.raw.once("finish", ended);
      reply.raw.once("close", ended);
    });
  }
  async pause(id: string) {
    if (!txPattern.test(id)) throw new Error("Invalid activation.");
    await this.lock.acquire("state", async () => {
      if (this.state && this.state.id !== id)
        throw new Error("A different operation owns app maintenance.");
      if (this.held(id)) return;
      if (!this.state)
        await this.record({ id, phase: "closing", workloads: [] });
      // New requests are refused from here on; ask long-lived ones to finish.
      for (const drain of this.drains) drain();
      const end = Date.now() + 30000;
      while (this.active) {
        if (Date.now() >= end)
          throw new Error("App requests are still active.");
        await delay(25);
      }
      if (this.state!.phase === "closing")
        await this.record({
          id,
          phase: "planned",
          workloads: await this.writers.inventory(),
        });
      await this.writers.pause(this.state!.workloads);
      await this.record({ ...this.state!, phase: "paused" });
    });
  }
  async resume(id: string, replaced: boolean) {
    if (!txPattern.test(id)) throw new Error("Invalid activation.");
    await this.lock.acquire("state", async () => {
      if (!this.state) return;
      if (this.state.id !== id)
        throw new Error("Unexpected app maintenance decision.");
      await this.writers.cleanReaders(id);
      if (this.state.phase !== "closing")
        await this.writers.resume(this.state.workloads, replaced);
      await unlink(join(this.dir, "fence"));
      await this.sync();
      this.state = undefined;
    });
  }
}
