import { createServer } from "node:http";
import { hostname } from "node:os";
import { mkdir, open, readFile, rename, unlink, lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import AsyncLock from "async-lock";
import {
  PatchStrategy,
  setHeaderOptions,
  type AppsV1Api,
  type CoreV1Api,
} from "@kubernetes/client-node";
import {
  workspaceResourceName,
  workspaceLabels,
  workspaceManager,
} from "../../workspace/model/workspace-access.js";
interface Target {
  agent: string;
  uid: string;
  replicas: number;
}
interface Plan {
  id: string;
  targets?: Target[];
  /** The rollback inventory is durable before the last writer has actually left. */
  draining?: true;
}
interface Reconciliation {
  park(): Promise<void>;
  beforeResume?(): Promise<void>;
  unpark(): void;
}
const tx = /^[a-f0-9]{32}$/;
async function sync(dir: string) {
  const f = await open(dir, "r");
  try {
    await f.sync();
  } finally {
    await f.close();
  }
}
/** Use the workspace controller's existing namespaced list/get/patch capabilities. Compare
 * UID and resourceVersion in each replica change. Only known teammate controllers can be scaled. */
export class WorkspaceClaimWriters {
  constructor(
    private readonly apps: Pick<
      AppsV1Api,
      | "listNamespacedStatefulSet"
      | "readNamespacedStatefulSet"
      | "patchNamespacedStatefulSet"
    >,
    private readonly core: Pick<CoreV1Api, "listNamespacedPod">,
    private readonly namespace: string,
    private readonly claim: string,
    private readonly self = hostname(),
  ) {}
  private owns(
    spec:
      | { volumes?: { persistentVolumeClaim?: { claimName: string } }[] }
      | undefined,
  ) {
    return spec?.volumes?.some(
      (v) => v.persistentVolumeClaim?.claimName === this.claim,
    );
  }
  async inventory() {
    const r = await this.apps.listNamespacedStatefulSet({
      namespace: this.namespace,
      limit: 1025,
    });
    if (r.metadata?._continue || r.items.length > 1024)
      throw new Error("Workspace workload inventory exceeds 1,024.");
    const targets: Target[] = [];
    for (const s of r.items) {
      if (!this.owns(s.spec?.template.spec)) continue;
      if (
        s.metadata?.name === "everything" &&
        s.metadata.labels?.app === "everything"
      )
        continue;
      // A zero-replica chart template without a release claim is never a writer.
      const agent = s.metadata?.labels?.[workspaceLabels.identity],
        replicas = s.spec?.replicas ?? 1;
      if (
        !agent ||
        !s.metadata?.uid ||
        s.metadata.labels?.[workspaceLabels.manager] !== workspaceManager ||
        workspaceResourceName(agent) !== s.metadata.name ||
        ![0, 1].includes(replicas)
      )
        throw new Error("An unknown controller mounts teammate storage.");
      targets.push({ agent, uid: s.metadata.uid, replicas });
    }
    await this.pods(targets);
    return targets;
  }
  async pods(targets: Target[]) {
    const r = await this.core.listNamespacedPod({
      namespace: this.namespace,
      limit: 2049,
    });
    if (r.metadata?._continue || r.items.length > 2048)
      throw new Error("Workspace pod inventory exceeds 2,048.");
    let writers = 0;
    for (const p of r.items) {
      if (!this.owns(p.spec)) continue;
      const owner = p.metadata?.ownerReferences?.find((o) => o.controller);
      if (
        p.metadata?.name === this.self &&
        owner?.kind === "StatefulSet" &&
        owner.name === "everything" &&
        p.metadata.labels?.app === "everything" &&
        !p.spec?.ephemeralContainers?.length
      )
        continue;
      const target = targets.find((t) => t.uid === owner?.uid);
      if (
        !target ||
        owner?.kind !== "StatefulSet" ||
        owner.name !== workspaceResourceName(target.agent) ||
        p.metadata?.labels?.[workspaceLabels.identity] !== target.agent ||
        p.metadata?.labels?.[workspaceLabels.manager] !== workspaceManager
      )
        throw new Error("An unknown pod mounts teammate storage.");
      writers++;
    }
    return writers;
  }
  async scale(target: Target, replicas: number) {
    const name = workspaceResourceName(target.agent),
      namespace = this.namespace,
      s = await this.apps.readNamespacedStatefulSet({ name, namespace });
    if (
      s.metadata?.uid !== target.uid ||
      s.metadata?.labels?.[workspaceLabels.manager] !== workspaceManager ||
      !this.owns(s.spec?.template.spec) ||
      !s.metadata?.resourceVersion
    )
      throw new Error("The teammate controller changed.");
    if (s.spec?.replicas === replicas) return;
    await this.apps.patchNamespacedStatefulSet(
      {
        name,
        namespace,
        body: [
          { op: "test", path: "/metadata/uid", value: target.uid },
          {
            op: "test",
            path: "/metadata/resourceVersion",
            value: s.metadata.resourceVersion,
          },
          { op: "replace", path: "/spec/replicas", value: replicas },
        ],
      },
      setHeaderOptions("Content-Type", PatchStrategy.JsonPatch),
    );
  }
}
export class WorkspaceWriterGate {
  private readonly lock = new AsyncLock();
  private plan: Plan | undefined;
  constructor(
    private readonly writers: Pick<
      WorkspaceClaimWriters,
      "inventory" | "scale" | "pods"
    >,
    private readonly reconcile: Reconciliation,
    private readonly dir: string,
  ) {}
  get held() {
    return this.plan !== undefined;
  }

  /** Keep resume behind an admitted Fleet transfer even if the caller loses its socket. */
  duringHold<T>(id: string, work: () => Promise<T>): Promise<T> {
    return this.lock.acquire("control", async () => {
      if (
        !tx.test(id) ||
        this.plan?.id !== id ||
        !this.plan.targets ||
        this.plan.draining
      )
        throw new Error("Fleet transfer requires the current writer hold.");
      return work();
    });
  }
  async load() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    let saved: string;
    try {
      saved = await readFile(join(this.dir, "hold"), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    this.plan = JSON.parse(saved);
    if (!this.plan || !tx.test(this.plan.id))
      throw new Error("Invalid workspace maintenance state.");
    await this.reconcile.park();
  }
  private async save(plan: Plan) {
    const path = join(this.dir, "hold"),
      f = await open(path + ".tmp", "w", 0o600);
    try {
      await f.writeFile(JSON.stringify(plan));
      await f.sync();
    } finally {
      await f.close();
    }
    await rename(path + ".tmp", path);
    await sync(this.dir);
    this.plan = plan;
  }
  async change(verb: string, id: string, commit: boolean) {
    return this.lock.acquire("control", async () => {
      if (verb === "probe") {
        await this.writers.inventory();
        return;
      }
      if (!tx.test(id) || (this.plan && this.plan.id !== id))
        throw new Error("Unexpected workspace decision.");
      if (verb === "pause") {
        if (!this.plan) await this.save({ id });
        await this.reconcile.park();
        const targets = this.plan?.targets ?? (await this.writers.inventory());
        await this.save({ id, targets, draining: true });
        for (const t of targets) await this.writers.scale(t, 0);
        const deadline = Date.now() + 60000;
        while (await this.writers.pods(targets)) {
          if (Date.now() > deadline)
            throw new Error("Teammate pods are still writing.");
          await delay(150);
        }
        // The completed form also admits recovery of decisions from previous releases.
        await this.save({ id, targets });
      } else if (verb === "resume") {
        if (!this.plan) return;
        await this.reconcile.beforeResume?.();
        if (!commit)
          for (const t of this.plan.targets ?? [])
            await this.writers.scale(t, t.replicas);
        await unlink(join(this.dir, "hold"));
        await sync(this.dir);
        this.plan = undefined;
        this.reconcile.unpark();
      } else throw new Error("Unknown workspace maintenance operation.");
    });
  }
  async serve(socket: string) {
    await mkdir(dirname(socket), { recursive: true, mode: 0o700 });
    try {
      if (!(await lstat(socket)).isSocket())
        throw new Error("Unexpected workspace control path.");
      await unlink(socket);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const server = createServer(
      { requestTimeout: 70000, maxHeaderSize: 2048 },
      async (req, res) => {
        try {
          if (req.method !== "POST") throw new Error();
          const chunks = [];
          let size = 0;
          for await (const b of req) {
            size += b.length;
            if (size > 256) throw new Error();
            chunks.push(b);
          }
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          await this.change(req.url!.slice(1), body.id, body.commit === true);
          res.writeHead(200).end("{}");
        } catch {
          res.writeHead(409).end();
        }
      },
    );
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, resolve);
    });
    return server;
  }
}
