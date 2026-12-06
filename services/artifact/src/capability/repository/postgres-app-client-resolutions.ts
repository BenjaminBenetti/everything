import type { DataSource } from "typeorm";
import type {
  AppClientIdentity,
  AppClientResolution,
} from "@everything/artifact-contracts/everything-api";
import { ArtifactEntity } from "../../artifact/schema/artifact-entity.js";
import { DeploymentEntity } from "../../deployment/schema/deployment-entity.js";
import type { AppClientResolutions } from "../interface/app-api-client-binding-repository.js";
import { AppApiClientBindingEntity } from "../schema/app-api-client-binding-entity.js";

/**
 * Resolve app client tokens from one consistent snapshot of the binding, the app, and its live
 * deployment, read in a REPEATABLE READ transaction; nothing is cached between requests. Tokens are
 * accepted only from this installation's issuer, which Everything verified with the same trust.
 */
export class PostgresAppClientResolutions implements AppClientResolutions {
  // ===========================================
  // Construction
  // ===========================================

  /** Bind the service's database and the issuer its realm signs tokens as. */
  constructor(
    private readonly database: Pick<DataSource, "manager">,
    private readonly issuer: string,
  ) {
    if (!issuer.trim()) throw new Error("A trusted issuer is required");
  }

  // ===========================================
  // Operations
  // ===========================================

  /** Match the binding exactly, then require the same owner's dynamic app to enable the API now. */
  async resolve({
    issuer,
    clientId,
    subject,
  }: AppClientIdentity): Promise<AppClientResolution | undefined> {
    if (issuer !== this.issuer || !clientId || !subject) return undefined;
    return this.database.manager.transaction(
      "REPEATABLE READ",
      async (manager) => {
        const [table] = (await manager.query(
          "SELECT to_regclass('public.app_api_client_bindings') IS NOT NULL AS present",
        )) as { present: boolean }[];
        // An installation that never adopted scoped clients has none to accept.
        if (!table?.present) return undefined;
        const binding = await manager
          .getRepository(AppApiClientBindingEntity)
          .findOneBy({ clientId, subject, state: "active" });
        if (!binding) return undefined;
        const artifact = await manager.getRepository(ArtifactEntity).findOneBy({
          id: binding.artifactId,
          ownerId: binding.ownerId,
          kind: "dynamic",
        });
        if (!artifact || artifact.liveDeployment === null) return undefined;
        const deployment = await manager
          .getRepository(DeploymentEntity)
          .findOneBy({
            ownerId: binding.ownerId,
            artifactId: artifact.id,
            release: artifact.liveDeployment,
          });
        return deployment?.capabilities.includes("everything-api")
          ? { ownerId: binding.ownerId, appId: artifact.id }
          : undefined;
      },
    );
  }
}
