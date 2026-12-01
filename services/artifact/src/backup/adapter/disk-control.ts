import { hkdfSync } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  V1PersistentVolumeClaim,
  V1StatefulSet,
  V1Service,
} from "@kubernetes/client-node";
import type { KubernetesClients } from "../../cluster/factory/kubernetes-client.js";
import { isNotFound } from "../../cluster/factory/kubernetes-client.js";
import {
  artifactLabels,
  diskClaimName,
  managerName,
} from "../../cluster/model/cluster-names.js";
import { artifactLimits } from "@everything/artifact-contracts";
import {
  activeDisk,
  diskManager,
  diskTransaction,
  generationAnnotation,
  retiredDisk,
  shadowName,
  txPattern,
} from "../model/disk-binding.js";
import { backupUuid } from "../model/secret-address.js";

export interface DiskItem {
  app: string;
  owner: string;
  gi: number;
  anchor: string;
}
export interface DiskCommand {
  id: string;
  app: string;
  gi: number;
  mode: "capture" | "populate" | "retire";
  anchor?: string;
}
interface Settings {
  namespace: string;
  image: string;
  storageClassName: string;
  token: string;
}
export interface AppDiskRow {
  id: string;
  owner_id: string;
  running: boolean;
  disk_gi: number | null;
  live_deployment: number | null;
}
const readerLabel = "everything.dev/backup-reader";
async function optional<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (e) {
    if (isNotFound(e)) return undefined;
    throw e;
  }
}
function labels(app: string) {
  return {
    [artifactLabels.managedBy]: managerName,
    [artifactLabels.artifactId]: app,
  };
}

/** The existing artifact authority operates only on a known app's filesystem claim. A transient
 * tokenless reader has one fixed image and one mount. The archive supplies neither workload specs
 * nor API addresses. Populated installations stage on a fresh shadow claim and retain the old disk. */
export class DiskControl {
  constructor(
    private readonly clients: KubernetesClients,
    private readonly settings: Settings,
    private readonly listApps: () => Promise<AppDiskRow[]>,
    private readonly held: (id: string) => boolean,
  ) {}
  private check(cmd: DiskCommand) {
    if (
      !this.held(cmd.id) ||
      !txPattern.test(cmd.id) ||
      !backupUuid.test(cmd.app) ||
      !Number.isInteger(cmd.gi) ||
      cmd.gi < 1 ||
      cmd.gi > artifactLimits.diskGi
    )
      throw new Error("The app disk is outside a protected operation.");
  }
  private claim(name: string) {
    return optional(() =>
      this.clients.core.readNamespacedPersistentVolumeClaim({
        namespace: this.settings.namespace,
        name,
      }),
    );
  }
  private size(p: V1PersistentVolumeClaim) {
    const s = p.spec,
      m = p.metadata,
      raw = s?.resources?.requests?.storage,
      match = raw?.match(/^([1-9][0-9]*)Gi$/);
    if (
      !match ||
      !m?.uid ||
      !m.resourceVersion ||
      m.namespace !== this.settings.namespace ||
      m.deletionTimestamp ||
      s?.accessModes?.join() !== "ReadWriteOnce" ||
      (s.volumeMode && s.volumeMode !== "Filesystem") ||
      s.dataSource ||
      s.dataSourceRef ||
      (this.settings.storageClassName &&
        s.storageClassName !== this.settings.storageClassName) ||
      Number(match[1]) > artifactLimits.diskGi
    )
      throw new Error("Unsupported app disk binding.");
    return Number(match[1]);
  }
  private async active(app: string, anchor: V1PersistentVolumeClaim) {
    this.size(anchor);
    const name = activeDisk(app, anchor);
    if (name === anchor.metadata!.name) return anchor;
    const p = await this.claim(name);
    if (
      !p ||
      p.metadata?.labels?.[diskTransaction] !==
        anchor.metadata!.annotations![generationAnnotation] ||
      p.metadata?.labels?.[artifactLabels.artifactId] !== app ||
      p.metadata?.labels?.[artifactLabels.managedBy] !== managerName
    )
      throw new Error("App disk generation is missing.");
    this.size(p);
    return p;
  }
  async list(id: string): Promise<DiskItem[]> {
    if (!this.held(id)) throw new Error("App writers must be paused.");
    const apps = await this.listApps();
    if (apps.length > 4096)
      throw new Error("App inventory exceeds the backup limit.");
    const known = new Map(apps.map((a) => [a.id, a]));
    const result: DiskItem[] = [];
    const pvcs = await this.clients.core.listNamespacedPersistentVolumeClaim({
      namespace: this.settings.namespace,
      labelSelector: artifactLabels.managedBy + "=" + managerName,
      limit: 8193,
    });
    if (pvcs.metadata?._continue || pvcs.items.length > 8192)
      throw new Error("App disk inventory exceeds backup limits.");
    const retired = new Set(
      pvcs.items
        .filter(
          (p) =>
            p.metadata?.annotations?.[retiredDisk] &&
            p.metadata?.name ===
              diskClaimName(p.metadata!.labels![artifactLabels.artifactId]!),
        )
        .map((p) => p.metadata!.labels![artifactLabels.artifactId]),
    );
    for (const p of pvcs.items) {
      const app = p.metadata?.labels?.[artifactLabels.artifactId],
        name = p.metadata?.name;
      if (app && retired.has(app)) continue;
      if (!app || !backupUuid.test(app) || !known.has(app))
        throw new Error("App disk has no catalog owner.");
      if (name !== diskClaimName(app)) {
        const tx = p.metadata!.labels?.[diskTransaction];
        if (!tx || shadowName(app, tx) !== name)
          throw new Error("Unclassified app claim.");
        continue;
      }
      const current = await this.active(app, p);
      result.push({
        app,
        owner: known.get(app)!.owner_id,
        gi: this.size(current),
        anchor: p.metadata!.uid!,
      });
    }
    const present = new Set(result.map((x) => x.app));
    if (
      apps.some(
        (a) =>
          a.running &&
          a.live_deployment !== null &&
          a.disk_gi !== null &&
          !present.has(a.id),
      )
    )
      throw new Error("A running app is missing its requested disk.");
    return result.sort((a, b) => a.app.localeCompare(b.app));
  }
  private readerName(c: DiskCommand) {
    return "disk-" + c.app.replaceAll("-", "") + "-" + c.id.slice(0, 16);
  }
  private async candidate(
    c: DiskCommand,
    anchor: V1PersistentVolumeClaim | undefined,
  ) {
    const namespace = this.settings.namespace;
    const name =
      !anchor || anchor.metadata?.labels?.[diskTransaction] === c.id
        ? diskClaimName(c.app)
        : shadowName(c.app, c.id);
    const body: V1PersistentVolumeClaim = {
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: {
        name,
        namespace,
        labels: { ...labels(c.app), [diskTransaction]: c.id },
      },
      spec: {
        accessModes: ["ReadWriteOnce"],
        volumeMode: "Filesystem",
        ...(this.settings.storageClassName
          ? { storageClassName: this.settings.storageClassName }
          : {}),
        resources: { requests: { storage: c.gi + "Gi" } },
      },
    };
    try {
      return await this.clients.core.createNamespacedPersistentVolumeClaim({
        namespace,
        body,
      });
    } catch (e) {
      if ((e as { code?: number }).code !== 409) throw e;
    }
    const existing = await this.claim(name);
    if (
      !existing ||
      existing.metadata?.labels?.[diskTransaction] !== c.id ||
      existing.metadata?.labels?.[artifactLabels.artifactId] !== c.app ||
      existing.metadata?.labels?.[artifactLabels.managedBy] !== managerName ||
      this.size(existing) !== c.gi
    )
      throw new Error("Conflicting candidate claim.");
    return existing;
  }
  async open(c: DiskCommand) {
    this.check(c);
    if (c.mode === "retire") throw new Error("Invalid reader mode.");
    const namespace = this.settings.namespace;
    const anchor = await this.claim(diskClaimName(c.app));
    if (c.anchor && c.anchor !== anchor?.metadata?.uid)
      throw new Error("The destination disk changed.");
    if (anchor) await this.active(c.app, anchor);
    const pvc =
      c.mode === "populate"
        ? await this.candidate(c, anchor)
        : anchor
          ? await this.active(c.app, anchor)
          : undefined;
    if (!pvc || this.size(pvc) !== c.gi)
      throw new Error("Unexpected app disk size.");
    const name = this.readerName(c),
      claim = pvc.metadata!.name!;
    const pods = await this.clients.core.listNamespacedPod({
      namespace,
      limit: 8193,
    });
    if (
      pods.metadata?._continue ||
      pods.items.length > 8192 ||
      pods.items.some((p) =>
        p.spec?.volumes?.some(
          (v) => v.persistentVolumeClaim?.claimName === claim,
        ),
      )
    )
      throw new Error("Another pod still has the app disk mounted.");
    const token = Buffer.from(
      hkdfSync(
        "sha256",
        this.settings.token,
        Buffer.alloc(0),
        "Everything backup disk " +
          [namespace, c.app, c.id, pvc.metadata!.uid, c.mode].join("/"),
        32,
      ),
    ).toString("hex");
    const mark = {
      [artifactLabels.managedBy]: diskManager,
      [readerLabel]: name,
      [diskTransaction]: c.id,
      [artifactLabels.artifactId]: c.app,
    };
    const selector = { [readerLabel]: name };
    const readOnly = c.mode === "capture";
    const worker: V1StatefulSet = {
      apiVersion: "apps/v1",
      kind: "StatefulSet",
      metadata: { name, namespace, labels: mark },
      spec: {
        replicas: 1,
        serviceName: name,
        selector: { matchLabels: selector },
        template: {
          metadata: { labels: mark },
          spec: {
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            terminationGracePeriodSeconds: 5,
            securityContext: {
              runAsUser: 1000,
              runAsGroup: 1000,
              runAsNonRoot: true,
              seccompProfile: { type: "RuntimeDefault" },
            },
            containers: [
              {
                name: "disk",
                image: this.settings.image,
                command: ["/usr/local/bin/backup-disk"],
                env: [
                  { name: "BACKUP_DISK_ROLE", value: c.mode },
                  { name: "BACKUP_DISK_TOKEN", value: token },
                ],
                securityContext: {
                  readOnlyRootFilesystem: true,
                  allowPrivilegeEscalation: false,
                  capabilities: { drop: ["ALL"] },
                },
                ports: [{ name: "disk", containerPort: 8097 }],
                readinessProbe: {
                  tcpSocket: { port: "disk" },
                  periodSeconds: 1,
                },
                resources: {
                  requests: { cpu: "25m", memory: "32Mi" },
                  limits: { cpu: "1", memory: "256Mi" },
                },
                volumeMounts: [
                  { name: "data", mountPath: "/data", readOnly },
                  { name: "scratch", mountPath: "/scratch" },
                ],
              },
            ],
            volumes: [
              {
                name: "data",
                persistentVolumeClaim: { claimName: claim, readOnly },
              },
              { name: "scratch", emptyDir: {} },
            ],
            ...(readOnly
              ? {}
              : {
                  securityContext: {
                    runAsUser: 1000,
                    runAsGroup: 1000,
                    runAsNonRoot: true,
                    fsGroup: 1000,
                    seccompProfile: { type: "RuntimeDefault" },
                  },
                }),
          },
        },
      },
    };
    const service: V1Service = {
      apiVersion: "v1",
      kind: "Service",
      metadata: { name, namespace, labels: mark },
      spec: {
        selector,
        ports: [{ name: "disk", port: 8097, targetPort: "disk" }],
      },
    };
    await this.clients.core.createNamespacedService({
      namespace,
      body: service,
    });
    await this.clients.apps.createNamespacedStatefulSet({
      namespace,
      body: worker,
    });
    const until = Date.now() + 90000;
    do {
      const state = await this.clients.apps.readNamespacedStatefulSet({
        name,
        namespace,
      });
      if (state.status?.readyReplicas === 1) return { token };
      await delay(250);
    } while (Date.now() < until);
    throw new Error("The app disk mount did not become ready.");
  }
  async close(c: DiskCommand) {
    this.check(c);
    const namespace = this.settings.namespace,
      name = this.readerName(c);
    const worker = await optional(() =>
        this.clients.apps.readNamespacedStatefulSet({ name, namespace }),
      ),
      svc = await optional(() =>
        this.clients.core.readNamespacedService({ name, namespace }),
      );
    for (const m of [worker?.metadata, svc?.metadata])
      if (
        m &&
        (m.labels?.[artifactLabels.managedBy] !== diskManager ||
          m.labels[diskTransaction] !== c.id ||
          m.labels[artifactLabels.artifactId] !== c.app ||
          !m.uid)
      )
        throw new Error("Unexpected disk reader ownership.");
    if (worker)
      await optional(() =>
        this.clients.apps.deleteNamespacedStatefulSet({
          namespace,
          name,
          body: {
            propagationPolicy: "Foreground",
            preconditions: { uid: worker.metadata!.uid! },
          },
        }),
      );
    if (svc)
      await optional(() =>
        this.clients.core.deleteNamespacedService({
          namespace,
          name,
          body: { preconditions: { uid: svc.metadata!.uid! } },
        }),
      );
    const until = Date.now() + 30000;
    while (
      await optional(() =>
        this.clients.apps.readNamespacedStatefulSet({ name, namespace }),
      )
    ) {
      if (Date.now() > until)
        throw new Error("App disk reader is still mounted.");
      await delay(250);
    }
  }
  async cleanReaders(id: string) {
    if (!txPattern.test(id)) throw new Error("Invalid reader transaction.");
    const namespace = this.settings.namespace,
      labelSelector =
        artifactLabels.managedBy +
        "=" +
        diskManager +
        "," +
        diskTransaction +
        "=" +
        id;
    const [workers, services] = await Promise.all([
      this.clients.apps.listNamespacedStatefulSet({
        namespace,
        labelSelector,
        limit: 4097,
      }),
      this.clients.core.listNamespacedService({
        namespace,
        labelSelector,
        limit: 4097,
      }),
    ]);
    if (workers.metadata?._continue || services.metadata?._continue)
      throw new Error("Too many disk readers.");
    const apps = new Set<string>();
    for (const m of [...workers.items, ...services.items]) {
      const app = m.metadata?.labels?.[artifactLabels.artifactId];
      if (
        !app ||
        !backupUuid.test(app) ||
        m.metadata?.name !==
          this.readerName({ app, id, gi: 1, mode: "capture" })
      )
        throw new Error("Unknown remaining disk reader.");
      apps.add(app);
    }
    for (const app of apps)
      await this.close({ app, id, gi: 1, mode: "capture" });
  }
  async resolve(c: DiskCommand, commit: boolean) {
    this.check(c);
    await this.close(c);
    const namespace = this.settings.namespace,
      name = diskClaimName(c.app);
    const anchor = await this.claim(name);
    if (c.anchor && c.anchor !== anchor?.metadata?.uid)
      throw new Error("Disk anchor changed.");
    if (c.mode === "retire") {
      if (!commit) return;
      if (!anchor || !c.anchor)
        throw new Error("Missing disk retention receipt.");
      await this.active(c.app, anchor);
      if (anchor.metadata?.annotations?.[retiredDisk] === c.id) return;
      const m = anchor.metadata!;
      m.annotations = { ...m.annotations, [retiredDisk]: c.id };
      await this.clients.core.replaceNamespacedPersistentVolumeClaim({
        namespace,
        name,
        body: anchor,
      });
      return;
    }
    const fresh = anchor?.metadata?.labels?.[diskTransaction] === c.id;
    const candidate = fresh
      ? anchor
      : await this.claim(shadowName(c.app, c.id));
    if (!candidate) {
      if (commit) throw new Error("Prepared disk is missing.");
      return;
    }
    if (
      candidate.metadata?.labels?.[diskTransaction] !== c.id ||
      candidate.metadata.labels[artifactLabels.managedBy] !== managerName ||
      candidate.metadata.labels[artifactLabels.artifactId] !== c.app ||
      this.size(candidate) !== c.gi
    )
      throw new Error("Unowned disk candidate.");
    if (!commit) {
      await this.clients.core.deleteNamespacedPersistentVolumeClaim({
        name: candidate.metadata.name!,
        namespace,
        body: {
          preconditions: {
            uid: candidate.metadata.uid!,
            resourceVersion: candidate.metadata.resourceVersion!,
          },
        },
      });
      return;
    }
    if (!anchor) throw new Error("Missing local disk anchor.");
    await this.active(c.app, anchor);
    if (fresh || anchor.metadata?.annotations?.[generationAnnotation] === c.id)
      return;
    const m = anchor.metadata!;
    m.annotations = { ...m.annotations, [generationAnnotation]: c.id };
    delete m.annotations[retiredDisk];
    await this.clients.core.replaceNamespacedPersistentVolumeClaim({
      name,
      namespace,
      body: anchor,
    });
  }
}
