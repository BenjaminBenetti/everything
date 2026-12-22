import { hasThreadResetCapability } from "@everything/artifact-contracts";
import type { AppBackendClient } from "@everything/artifact-contracts/everything-api";
import type { EverythingApiCapability } from "../../capability/service/everything-api-capability.js";
import type { DeploymentRepository } from "../../deployment/interface/deployment-repository.js";
import type { RunningRelease } from "../../deployment/interface/workload-orchestrator.js";
import type {
  ArtifactRepository,
  WithinArtifactScope,
} from "../interface/artifact-repository.js";
import { currentDeploymentRelease } from "../model/artifact.js";
import type { ArtifactLock } from "./artifact-lock.js";

/** Check the verified backend against the app's live deployment for each reset. */
export class ThreadResetPermission {
  // ===========================================
  // Construction
  // ===========================================

  /** Share the app's lock with deployments, lifecycle operations and client reconciliation. */
  constructor(
    private readonly artifacts: Pick<ArtifactRepository, "getById">,
    private readonly deployments: Pick<DeploymentRepository, "findByRelease">,
    private readonly clients: Pick<EverythingApiCapability, "currentClient">,
    private readonly runtime: RunningRelease,
    private readonly lock: Pick<ArtifactLock, "run">,
  ) {}

  // ===========================================
  // Operations
  // ===========================================

  /** Decide each reset afresh, using only the app and account verified by Everything. */
  async allowed(
    scope: WithinArtifactScope,
    client: AppBackendClient,
  ): Promise<boolean> {
    const current = await this.current(scope);
    if (!current) return false;
    const { app, deployment } = current;
    // Access tokens have second precision. Discard tokens issued before this deployment.
    const deployed = Math.floor(Date.parse(deployment.createdAt) / 1000);
    if (!(client.issuedAt >= deployed)) return false;

    // Allow stops and deployments during slow external checks. Recheck the exact deployment
    // under the writer lock before accepting the result.
    if (
      !(await this.runtime.isReleaseRunning(app.id, deployment.release)) ||
      !(await this.clients.currentClient(app, client))
    )
      return false;
    return this.lock.run(
      app.id,
      async () => (await this.current(scope))?.deployment.id === deployment.id,
    );
  }

  // ===========================================
  // Release policy
  // ===========================================

  /** Resolve by immutable ID, owner and current release only. */
  private async current(scope: WithinArtifactScope) {
    const app = await this.artifacts.getById(
      { ownerId: scope.ownerId },
      scope.artifactId,
    );
    if (!app?.running) return undefined;
    const release = currentDeploymentRelease(app);
    if (release === null) return undefined;
    const deployment = await this.deployments.findByRelease(scope, release);
    return deployment?.release === release &&
      hasThreadResetCapability(deployment.capabilities)
      ? { app, deployment }
      : undefined;
  }
}
