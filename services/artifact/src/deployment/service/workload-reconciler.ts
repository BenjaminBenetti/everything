import { createHash, randomBytes } from "node:crypto";
import type { ArtifactRepository } from "../../artifact/interface/artifact-repository.js";
import type { Artifact } from "../../artifact/model/artifact.js";
import type { ArtifactLock } from "../../artifact/service/artifact-lock.js";
import {
  AppApiClientDeletingError,
  AppApiNotReadyError,
} from "../../capability/error/app-api-client-errors.js";
import type { ArtifactCapabilities } from "../../capability/interface/artifact-capabilities.js";
import {
  credentialSecretName,
  imageRepository,
} from "../../cluster/model/cluster-names.js";
import type { CredentialGrantRepository } from "../../credential/interface/credential-grant-repository.js";
import type { CredentialSecrets } from "../../credential/interface/credential-secrets.js";
import type { CredentialBinding } from "../../credential/model/credential-binding.js";
import { holdsWithdrawnCredential } from "../../credential/model/credential-status.js";
import type { ArtifactDatabases } from "../../database/interface/artifact-databases.js";
import type { DeploymentRepository } from "../interface/deployment-repository.js";
import type { WorkloadOrchestrator } from "../interface/workload-orchestrator.js";

/** Names of the Secrets an app's current grants read from. */
function grantedSecrets(
  artifactId: string,
  bindings: readonly CredentialBinding[],
): ReadonlySet<string> {
  return new Set(
    bindings.map((binding) =>
      credentialSecretName(artifactId, binding.credentialId, binding.version),
    ),
  );
}

/** Brings Kubernetes in line with each dynamic artifact's live deployment, stored in PostgreSQL. */
export class WorkloadReconciler {
  // ===========================================
  // Construction
  // ===========================================

  /** Inject stored state, resource provisioners, and the lock shared with deployment and deletion. */
  constructor(
    private readonly artifacts: Pick<ArtifactRepository, "list" | "getById">,
    private readonly deployments: Pick<DeploymentRepository, "findByRelease">,
    private readonly orchestrator: WorkloadOrchestrator,
    private readonly databases: ArtifactDatabases,
    private readonly pullHost: string,
    private readonly capabilities: ArtifactCapabilities,
    private readonly lock: ArtifactLock,
    private readonly grants: Pick<CredentialGrantRepository, "list">,
    private readonly credentialSecrets: Pick<
      CredentialSecrets,
      "prune" | "stored"
    >,
  ) {}

  // ===========================================
  // Operations
  // ===========================================

  /**
   * Run the live deployment with the app's current credential grants, or stop the workload when the
   * app is stopped or undeployed. Grants come only from their own table, never from a deployment
   * record, so an earlier release can't bring back a withdrawn credential.
   */
  async reconcile(artifact: Artifact): Promise<void> {
    if (artifact.kind !== "dynamic") return;
    const scope = { ownerId: artifact.ownerId, artifactId: artifact.id };
    const deployment =
      artifact.liveDeployment === null
        ? undefined
        : await this.deployments.findByRelease(scope, artifact.liveDeployment);
    const bindings = await this.grants.list(scope);
    // Withdrawing access comes first and depends on nothing else: any process holding a withdrawn
    // credential or an older value is deleted, and copies no grant reads are removed, before the
    // database, capabilities, or new workload are provisioned, any of which may fail. A rolling
    // update would also keep the old pod until a new one is ready, and a new one may never be.
    const held =
      (await this.orchestrator.heldCredentials(artifact.id)).get(artifact.id) ??
      [];
    if (holdsWithdrawnCredential(held, bindings))
      await this.orchestrator.stop(artifact.id);
    await this.credentialSecrets.prune(
      artifact.id,
      grantedSecrets(artifact.id, bindings),
    );
    if (!artifact.running || !deployment) {
      await this.orchestrator.stop(artifact.id);
      return;
    }
    // An app being deleted never runs again, whatever its record or release says, and whether or not
    // that release enables the Everything API; deleting it again finishes the deletion.
    await this.stoppingIfDeleting(artifact, () =>
      this.capabilities.admit(artifact),
    );
    let databaseFingerprint: string | null = null;
    if (deployment.database) {
      const password =
        (await this.orchestrator.databasePassword(artifact.id)) ??
        randomBytes(24).toString("hex");
      await this.orchestrator.writeDatabaseSecret(
        artifact.id,
        await this.databases.ensure(artifact.id, password),
      );
      databaseFingerprint = createHash("sha256")
        .update(password)
        .digest("hex")
        .slice(0, 16);
    }
    // A deletion that began meanwhile is refused the same way.
    const capabilities = await this.stoppingIfDeleting(artifact, () =>
      this.capabilities.reconcile(artifact, deployment.capabilities),
    );
    await this.orchestrator.apply({
      artifactId: artifact.id,
      slug: artifact.slug,
      image: `${this.pullHost}/${imageRepository(artifact.id)}@${deployment.imageDigest}`,
      settings: {
        port: deployment.port,
        memoryRequestMi: deployment.memoryRequestMi,
        memoryLimitMi: deployment.memoryLimitMi,
        cpuRequestMilli: deployment.cpuRequestMilli,
        cpuLimitMilli: deployment.cpuLimitMilli,
        env: deployment.env,
        database: deployment.database,
        capabilities: deployment.capabilities,
        diskGi: deployment.diskGi,
        healthPath: deployment.healthPath,
      },
      release: deployment.release,
      databaseFingerprint,
      capabilities,
      credentials: bindings.map(({ env, credentialId, version }) => ({
        env,
        credentialId,
        version,
      })),
    });
  }

  /** Run `work`; if it finds the app being deleted, stop the app's workload before refusing. */
  private async stoppingIfDeleting<T>(
    artifact: Artifact,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof AppApiClientDeletingError)
        await this.orchestrator.stop(artifact.id);
      throw error;
    }
  }

  /**
   * Bring apps back after a maintenance hold replaced their data, while every other writer is still
   * held: stop the workloads of `prior` apps that no longer exist, then reconcile each app. Two known
   * states leave an app stopped instead of ending the resume, which would otherwise be retried for
   * ever: an app being deleted keeps its deletion record and stays stopped until deleting it again
   * finishes; an app waiting for what new Everything API clients need starts at a later
   * reconciliation, once the installation is ready. Any other failure ends the resume, as before.
   */
  async resume(prior: readonly { readonly app: string }[]): Promise<void> {
    const current = await this.artifacts.list({ kind: "dynamic" });
    const ids = new Set(current.map((artifact) => artifact.id));
    for (const { app } of prior)
      if (!ids.has(app)) await this.orchestrator.stop(app);
    for (const artifact of current)
      try {
        await this.reconcile(artifact);
      } catch (error) {
        if (
          !(error instanceof AppApiClientDeletingError) &&
          !(error instanceof AppApiNotReadyError)
        )
          throw error;
        await this.orchestrator.stop(artifact.id);
        console.warn("App left stopped after maintenance", {
          artifact: artifact.id,
          code: error.code,
        });
      }
  }

  /**
   * Reconcile every dynamic artifact, for example after a restart; one failure does not stop the
   * rest. Credential Secrets left behind by deleted apps are removed afterwards.
   */
  async reconcileAll(): Promise<void> {
    for (const artifact of await this.artifacts.list({ kind: "dynamic" }))
      await this.lock
        .run(artifact.id, async () => {
          const current = await this.artifacts.getById(
            { ownerId: artifact.ownerId },
            artifact.id,
          );
          if (current) await this.reconcile(current);
        })
        .catch((error: unknown) =>
          console.error("Artifact reconciliation failed", {
            artifact: artifact.id,
            name: (error as Error).name,
            code: (error as { code?: unknown }).code,
          }),
        );
    await this.removeOrphanedCredentials().catch((error: unknown) =>
      console.error("Credential cleanup failed", {
        name: (error as Error).name,
        code: (error as { code?: unknown }).code,
      }),
    );
  }

  /**
   * Stop accepting the app's capability credentials before anything about its deletion can fail, so
   * a deletion that fails part way stays revoked instead of being set up again by reconciliation.
   */
  async withdraw(artifact: Artifact): Promise<void> {
    if (artifact.kind !== "dynamic") return;
    await this.capabilities.withdraw(artifact);
  }

  /**
   * Stop the app's processes and delete its credential copies first, then revoke API clients and
   * keys and delete its Kubernetes objects, disk, role, and schema. A failure in a later step can't
   * leave a process holding credentials.
   */
  async remove(artifact: Artifact): Promise<void> {
    if (artifact.kind !== "dynamic") return;
    await this.orchestrator.stop(artifact.id);
    await this.credentialSecrets.prune(artifact.id, new Set());
    await this.capabilities.remove(artifact);
    await this.orchestrator.remove(artifact.id);
    await this.databases.remove(artifact.id);
  }

  // ===========================================
  // Cleanup
  // ===========================================

  /** Delete credential Secrets of apps that no longer exist, confirming each under its lock. */
  private async removeOrphanedCredentials(): Promise<void> {
    const dynamicIds = async () =>
      new Set(
        (await this.artifacts.list({ kind: "dynamic" })).map(({ id }) => id),
      );
    const known = await dynamicIds();
    const orphans = new Set(
      (await this.credentialSecrets.stored())
        .map((secret) => secret.artifactId)
        .filter((artifactId) => !known.has(artifactId)),
    );
    for (const artifactId of orphans)
      await this.lock.run(artifactId, async () => {
        if ((await dynamicIds()).has(artifactId)) return;
        await this.orchestrator.stop(artifactId);
        await this.credentialSecrets.prune(artifactId, new Set());
      });
  }
}
