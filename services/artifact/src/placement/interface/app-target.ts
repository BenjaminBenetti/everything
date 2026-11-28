import type {
  ArtifactDeploymentSettings,
  ArtifactFile,
} from "@everything/artifact-contracts";
import type { WorkloadOrchestrator } from "../../deployment/interface/workload-orchestrator.js";
import type { ArtifactDatabases } from "../../database/interface/artifact-databases.js";
import type { CredentialSecrets } from "../../credential/interface/credential-secrets.js";
import type { CapabilitySecretReader } from "../../capability/interface/capability-secret-reader.js";
import type { CapabilitySecrets } from "../../capability/interface/artifact-capabilities.js";
import type { EverythingApiEndpoints } from "../../capability/service/everything-api-capability.js";
import type { BuildRunner } from "../../image/interface/build-runner.js";
import type { ImageRegistry } from "../../image/interface/image-registry.js";
import type { TargetDescriptor } from "../service/deployment-targets.js";

/** Infrastructure belonging to one target. Its build and runtime share a registry. */
export interface AppTarget extends TargetDescriptor {
  verifyIdentity?(): Promise<void>;
  readonly runner: BuildRunner;
  readonly registry: ImageRegistry;
  readonly pushHost: string;
  readonly pullHost: string;
  readonly sourceUrl: string;
  readonly workloads: WorkloadOrchestrator;
  readonly credentials: CredentialSecrets;
  readonly capabilitySecrets: CapabilitySecrets & CapabilitySecretReader;
  readonly databases: ArtifactDatabases;
  readonly apiEndpoints: EverythingApiEndpoints;
  upstream(id: string): string;
  validateSettings(settings: ArtifactDeploymentSettings): Promise<void>;
  /** Remote registries hold static files and build contexts as immutable OCI content. */
  readonly staticOrigin?: string;
  readonly content?: {
    publish(
      id: string,
      revision: number,
      files: readonly ArtifactFile[],
    ): Promise<string>;
    sourceImage(
      id: string,
      build: number,
      files: readonly ArtifactFile[],
    ): Promise<string>;
  };
}
