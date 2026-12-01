import { setTimeout as delay } from "node:timers/promises";
import type { KubernetesClients } from "../../cluster/factory/kubernetes-client.js";
import {
  artifactLabels,
  artifactResourceName,
  managerName,
} from "../../cluster/model/cluster-names.js";
import type { AppWriters, WorkloadRef } from "./app-writer-gate.js";
import { backupUuid } from "../model/secret-address.js";

/** Only controllers managed by this release for catalog-owned apps may be scaled. Kubernetes
 * pod deletion is observed before granting the disk owner a lease. Fleet namespaces are never used. */
export class KubernetesAppWriters implements AppWriters {
  constructor(
    private readonly k: KubernetesClients,
    private readonly apps: string,
    private readonly builds: string,
    private readonly ids: () => Promise<Set<string>>,
    private readonly reconcile: (prior: WorkloadRef[]) => Promise<void>,
    private readonly cleanup: (id: string) => Promise<void>,
  ) {}
  async inventory() {
    const known = await this.ids(),
      refs: WorkloadRef[] = [],
      namespace = this.apps;
    const jobs = await this.k.batch.listNamespacedJob({
      namespace: this.builds,
      limit: 4097,
    });
    if (
      jobs.metadata?._continue ||
      jobs.items.some(
        (j) =>
          !j.status?.conditions?.some(
            (c) =>
              (c.type === "Complete" || c.type === "Failed") &&
              c.status === "True",
          ),
      )
    )
      throw new Error("App builds are still writing.");
    const pods = await this.k.core.listNamespacedPod({
      namespace: this.builds,
      limit: 4097,
    });
    if (
      pods.metadata?._continue ||
      pods.items.some(
        (p) => p.status?.phase !== "Succeeded" && p.status?.phase !== "Failed",
      )
    )
      throw new Error("A build pod is still active.");
    const controllers = await Promise.all([
      this.k.apps.listNamespacedDeployment({ namespace, limit: 4097 }),
      this.k.apps.listNamespacedStatefulSet({ namespace, limit: 4097 }),
    ]);
    for (const [i, list] of controllers.entries()) {
      if (list.metadata?._continue || list.items.length > 4096)
        throw new Error("Too many app workloads.");
      for (const c of list.items) {
        const m = c.metadata,
          app = m?.labels?.[artifactLabels.artifactId];
        const replicas = c.spec?.replicas ?? 1;
        if (
          !m?.uid ||
          !app ||
          !backupUuid.test(app) ||
          !known.has(app) ||
          m.name !== artifactResourceName(app) ||
          m.labels?.[artifactLabels.managedBy] !== managerName ||
          m.deletionTimestamp ||
          replicas < 0 ||
          replicas > 1
        )
          throw new Error("An unknown writer is using the app namespace.");
        refs.push({
          kind: i === 0 ? "deployment" : "statefulset",
          app,
          uid: m.uid,
          replicas,
        });
      }
    }
    const current = await this.k.core.listNamespacedPod({
      namespace,
      limit: 8193,
    });
    if (
      current.metadata?._continue ||
      current.items.some(
        (p) =>
          p.metadata?.labels?.[artifactLabels.managedBy] !== managerName ||
          !refs.some(
            (r) => r.app === p.metadata?.labels?.[artifactLabels.artifactId],
          ),
      )
    )
      throw new Error("An unknown pod is using the app namespace.");
    return refs;
  }
  private async scale(r: WorkloadRef, n: number) {
    if (!backupUuid.test(r.app) || !r.uid || ![0, 1].includes(n))
      throw new Error("Invalid app workload record.");
    const request = { namespace: this.apps, name: artifactResourceName(r.app) };
    if (r.kind === "statefulset") {
      const c = await this.k.apps.readNamespacedStatefulSet(request);
      if (
        c.metadata?.uid !== r.uid ||
        !c.spec ||
        c.metadata.labels?.[artifactLabels.managedBy] !== managerName
      )
        throw new Error("App StatefulSet changed.");
      if (c.spec.replicas !== n) {
        c.spec.replicas = n;
        await this.k.apps.replaceNamespacedStatefulSet({ ...request, body: c });
      }
    } else if (r.kind === "deployment") {
      const c = await this.k.apps.readNamespacedDeployment(request);
      if (
        c.metadata?.uid !== r.uid ||
        !c.spec ||
        c.metadata.labels?.[artifactLabels.managedBy] !== managerName
      )
        throw new Error("App Deployment changed.");
      if (c.spec.replicas !== n) {
        c.spec.replicas = n;
        await this.k.apps.replaceNamespacedDeployment({ ...request, body: c });
      }
    } else throw new Error("Unknown app workload.");
  }
  async pause(set: WorkloadRef[]) {
    for (const ref of set) await this.scale(ref, 0);
    const until = Date.now() + 60000;
    for (;;) {
      const pods = await this.k.core.listNamespacedPod({
        namespace: this.apps,
        limit: 1,
      });
      if (!pods.items.length && !pods.metadata?._continue) return;
      if (Date.now() > until) throw new Error("App pods have not drained.");
      await delay(250);
    }
  }
  async resume(set: WorkloadRef[], replaced: boolean) {
    if (replaced) {
      await this.reconcile(set);
      return;
    }
    for (const r of set) await this.scale(r, r.replicas);
  }
  async cleanReaders(id: string) {
    await this.cleanup(id);
  }
}
