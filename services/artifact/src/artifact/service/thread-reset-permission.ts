import {
  requestsThreadReset,
  type ArtifactAuthor,
  type ThreadResetPermissionInput,
} from "@everything/artifact-contracts";
import type { AppBackendClient } from "@everything/artifact-contracts/everything-api";
import type { EverythingApiCapability } from "../../capability/service/everything-api-capability.js";
import type { DeploymentRepository } from "../../deployment/interface/deployment-repository.js";
import type { RunningRelease } from "../../deployment/interface/workload-orchestrator.js";
import type { Deployment } from "../../deployment/model/deployment.js";
import {
  ArtifactNotFoundError,
  OwnerActionRequiredError,
  ThreadResetRequestChangedError,
} from "../error/artifact-errors.js";
import type {
  ArtifactRepository,
  WithinArtifactScope,
} from "../interface/artifact-repository.js";
import type { Artifact } from "../model/artifact.js";
import type { ArtifactLock } from "./artifact-lock.js";

/** Keep the owner's decision separate from everything that teammates can deploy or edit. */
export class ThreadResetPermission {
  // ===========================================
  // Construction
  // ===========================================

  /** Share the app's lock with deployments, lifecycle operations and client reconciliation. */
  constructor(
    private readonly artifacts: Pick<ArtifactRepository, "getById">,
    private readonly deployments: Pick<
      DeploymentRepository,
      "findByRelease" | "setThreadResetAllowed"
    >,
    private readonly clients: Pick<EverythingApiCapability, "currentClient">,
    private readonly runtime: RunningRelease,
    private readonly lock: Pick<ArtifactLock, "run">,
  ) {}

  // ===========================================
  // Operations
  // ===========================================

  /** Only the owner's decision about the release they saw applies. Revocation needs no working pod. */
  async change(
    scope: WithinArtifactScope,
    actor: ArtifactAuthor,
    { release, allowed }: ThreadResetPermissionInput,
  ): Promise<void> {
    const { ownerId, artifactId } = scope;
    if (actor.id !== ownerId) throw new OwnerActionRequiredError();
    await this.lock.run(artifactId, async () => {
      const app = await this.artifacts.getById({ ownerId }, artifactId);
      if (!app) throw new ArtifactNotFoundError();
      if (app.release !== release || !(await this.request(app)))
        throw new ThreadResetRequestChangedError();
      if (
        !(await this.deployments.setThreadResetAllowed(scope, release, allowed))
      )
        throw new ThreadResetRequestChangedError();
    });
  }

  /** Decide each reset afresh, using only the app and account verified by Everything. */
  async allowed(
    scope: WithinArtifactScope,
    client: AppBackendClient,
  ): Promise<boolean> {
    const approved = await this.approved(scope);
    if (!approved) return false;
    const { app, deployment } = approved;
    // Access tokens have second precision. Discard tokens issued before this deployment.
    const deployed = Math.floor(Date.parse(deployment.createdAt) / 1000);
    if (!(client.issuedAt >= deployed)) return false;

    // A slow pod or identity provider lookup must never hold up a revocation. Check the
    // exact deployment again under the writer lock in case the decision changed meanwhile.
    if (
      !(await this.runtime.isReleaseRunning(app.id, deployment.release)) ||
      !(await this.clients.currentClient(app, client))
    )
      return false;
    return this.lock.run(
      app.id,
      async () => (await this.approved(scope))?.deployment.id === deployment.id,
    );
  }

  // ===========================================
  // Release policy
  // ===========================================

  /** Only a running app's current deployment can exercise its approval. */
  private async approved({ ownerId, artifactId }: WithinArtifactScope) {
    const app = await this.artifacts.getById({ ownerId }, artifactId);
    if (!app?.running) return undefined;
    const deployment = await this.request(app);
    return deployment?.threadResetAllowed === true
      ? { app, deployment }
      : undefined;
  }

  /** Resolve by immutable ID and current release only, including when stopped. */
  private async request(app: Artifact): Promise<Deployment | undefined> {
    if (
      app.kind !== "dynamic" ||
      app.liveDeployment !== app.release ||
      app.release < 1
    )
      return undefined;
    const deployment = await this.deployments.findByRelease(
      { ownerId: app.ownerId, artifactId: app.id },
      app.release,
    );
    return deployment && requestsThreadReset(deployment.capabilities)
      ? deployment
      : undefined;
  }
}
