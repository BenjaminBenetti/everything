import type { OwnedEntity } from "@everything/persistence/entity";
import {
  deploymentCapabilitiesProblem,
  type ArtifactAuthor,
  type ArtifactCapability,
  type ArtifactDeploymentSettings,
} from "@everything/artifact-contracts";

/** Number of deployments kept per artifact; the live deployment is always kept. */
export const deploymentRetention = 20;

/** A release of a dynamic artifact: one build with its runtime settings. */
export interface Deployment extends OwnedEntity, ArtifactDeploymentSettings {
  readonly artifactId: string;
  readonly release: number;
  readonly author: ArtifactAuthor;
  readonly build: number;
  readonly imageDigest: string;
}

/** Stored columns of a deployment, with its author flattened. */
export interface DeploymentRecord extends Omit<Deployment, "author"> {
  readonly authorId: string;
  readonly authorName: string;
  /** Compatibility with v0.28 releases. New rows derive this solely from capabilities. */
  readonly threadResetAllowed: boolean;
}

/** A new deployment's release, build, and settings. */
export type NewDeployment = Omit<
  Deployment,
  "id" | "ownerId" | "artifactId" | "createdAt"
>;

/**
 * Older releases stored pending and revoked reset requests in the capability list. Treat both
 * as absent on read, including in backups, so an unrelated deployment cannot enable them.
 * Catalogs from before the column was added have no evidence of enabled resets either.
 */
export function effectiveDeploymentCapabilities(
  capabilities: readonly ArtifactCapability[],
  threadResetAllowed: boolean | undefined,
): readonly ArtifactCapability[] {
  if (
    deploymentCapabilitiesProblem(capabilities) ||
    (threadResetAllowed !== undefined &&
      typeof threadResetAllowed !== "boolean") ||
    (threadResetAllowed && !capabilities.includes("teammate-thread-reset"))
  )
    throw new Error("Invalid stored app capabilities.");
  return threadResetAllowed
    ? capabilities
    : capabilities.filter((name) => name !== "teammate-thread-reset");
}
