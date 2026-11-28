import type { PodCredentials } from "../../credential/model/credential-status.js";
import { credentialSecretName } from "../../cluster/model/cluster-names.js";
import type { CredentialGrantRepository } from "../../credential/interface/credential-grant-repository.js";
import { DeploymentTargetError } from "../error/placement-errors.js";
import type { ArtifactRepository } from "../../artifact/interface/artifact-repository.js";
import type { Artifact } from "../../artifact/model/artifact.js";
import type { ArtifactLock } from "../../artifact/service/artifact-lock.js";
import type { CredentialSecrets } from "../../credential/interface/credential-secrets.js";
import type { WorkloadOrchestrator } from "../../deployment/interface/workload-orchestrator.js";
import type { WorkloadReconciler } from "../../deployment/service/workload-reconciler.js";
import type { AppTarget } from "../interface/app-target.js";
import type { DeploymentTargets } from "./deployment-targets.js";

/** Route individual observations and writes by the app, global inventory by the targets in use. */
export class PlacedResources {
  constructor(
    readonly targets: DeploymentTargets<AppTarget>,
    private readonly artifacts: Pick<
      ArtifactRepository,
      "getById" | "list" | "update"
    >,
    private readonly grants: Pick<CredentialGrantRepository, "list">,
    private readonly lock: ArtifactLock,
    private readonly runtime: (target: AppTarget) => WorkloadReconciler,
  ) {}

  async targetFor(id: string): Promise<AppTarget> {
    const artifact = await this.artifacts.getById({ kind: "dynamic" }, id);
    if (!artifact) throw new Error("The app has no runtime placement");
    return this.verified(artifact.targetId);
  }

  private async verified(id = "local"): Promise<AppTarget> {
    const target = this.targets.recorded(id);
    await target.verifyIdentity?.();
    return target;
  }

  private async inUse(id?: string, ownerId?: string): Promise<AppTarget[]> {
    const scope = ownerId ? { ownerId } : { kind: "dynamic" as const };
    const apps = id
      ? [await this.artifacts.getById(scope, id)]
      : await this.artifacts.list(scope);
    const ids = new Set<string>();
    for (const app of apps) {
      if (app?.kind !== "dynamic") continue;
      ids.add(app.targetId ?? "local");
      if (app.retiringTargetId) ids.add(app.retiringTargetId);
    }
    return Promise.all(Array.from(ids, (target) => this.verified(target)));
  }

  readonly credentials: CredentialSecrets = {
    write: async (id, ...args) =>
      (await this.targetFor(id)).credentials.write(id, ...args),
    prune: async (id, keep) =>
      (await this.targetFor(id)).credentials.prune(id, keep),
    read: async (name, id) => {
      if (!id) throw new Error("A credential lookup requires its app");
      return (await this.targetFor(id)).credentials.read(name);
    },
    stored: async (id, ownerId) =>
      (
        await Promise.all(
          (await this.inUse(id, ownerId)).map((target) =>
            target.credentials.stored(id),
          ),
        )
      ).flat(),
  };

  /** Credential withdrawal must count processes on both sides of an unfinished move. */
  readonly observer: Pick<
    WorkloadOrchestrator,
    "runtimes" | "heldCredentials" | "logs"
  > = {
    runtimes: async (id, ownerId) =>
      new Map(
        (
          await Promise.all(
            (await this.inUse(id, ownerId)).map(async (target) => [
              ...(await target.workloads.runtimes(id)),
            ]),
          )
        ).flat(),
      ),
    heldCredentials: async (id, ownerId) => {
      const held = new Map<string, readonly PodCredentials[]>();
      for (const target of await this.inUse(id, ownerId))
        for (const [app, pods] of await target.workloads.heldCredentials(id))
          held.set(app, [...(held.get(app) ?? []), ...pods]);
      return held;
    },
    logs: async (id, options) =>
      (await this.targetFor(id)).workloads.logs(id, options),
  };

  /** Retire a stopped stateless release at the recorded old target; retry after interruption. */
  private async retire(app: Artifact, deleting = false): Promise<boolean> {
    if (!app.retiringTargetId) return true;
    const old = await this.verified(app.retiringTargetId);
    const current = await this.verified(app.targetId);
    await old.workloads.stop(app.id);
    if ((await old.workloads.heldCredentials(app.id)).get(app.id)?.length)
      return false;
    if (!deleting) {
      const installed = await current.credentials.stored(app.id);
      for (const grant of await this.grants.list({
        ownerId: app.ownerId,
        artifactId: app.id,
      })) {
        const name = credentialSecretName(
          app.id,
          grant.credentialId,
          grant.version,
        );
        if (
          installed.some(
            (copy) => copy.name === name && copy.valueId === grant.valueId,
          )
        )
          continue;
        const value = await old.credentials.read(name);
        if (!value || !grant.valueId)
          throw new DeploymentTargetError(
            "Restore the app’s granted credential to finish the cluster change.",
          );
        await current.credentials.write(
          app.id,
          grant.credentialId,
          grant.version,
          grant.valueId,
          value,
        );
      }
      const key = await old.capabilitySecrets.read(app.id, "api-key");
      if (key) await current.capabilitySecrets.write(app.id, "api-key", key);
    }
    await old.workloads.remove(app.id);
    await old.credentials.prune(app.id, new Set());
    await old.capabilitySecrets.remove(app.id, "api-key");
    await old.capabilitySecrets.remove(app.id, "everything-api");
    await this.artifacts.update({ ownerId: app.ownerId }, app.id, {
      retiringTargetId: null,
      updatedBy: app.updatedBy,
    });
    return true;
  }

  async reconcile(app: Artifact): Promise<void> {
    if (app.kind !== "dynamic") return;
    if (!(await this.retire(app))) return;
    await this.runtime(await this.verified(app.targetId)).reconcile(app);
  }

  async remove(app: Artifact): Promise<void> {
    if (app.kind !== "dynamic") return;
    if (!(await this.retire(app, true)))
      throw new DeploymentTargetError(
        "Wait for the previous cluster’s pods to stop, then delete the app again.",
      );
    await this.runtime(await this.verified(app.targetId)).remove(app);
  }

  async reconcileAll(movesOnly = false): Promise<void> {
    const apps = await this.artifacts.list({
      kind: "dynamic",
      ...(movesOnly ? { retiring: true as const } : {}),
    });
    for (const app of apps) {
      try {
        await this.lock.run(app.id, async () => {
          const current = await this.artifacts.getById(
            { ownerId: app.ownerId },
            app.id,
          );
          if (current && (!movesOnly || current.retiringTargetId))
            await this.reconcile(current);
        });
      } catch {
        console.error("App reconciliation will retry", { artifact: app.id });
      }
    }
    if (movesOnly) return;
    const ids = new Set(apps.map((app) => app.targetId ?? "local"));
    if (!ids.size) ids.add((await this.targets.status()).selected);
    for (const id of ids) {
      try {
        await this.runtime(await this.verified(id)).removeOrphanedCredentials();
      } catch {
        console.error("App credential cleanup will retry", { target: id });
      }
    }
  }
}
