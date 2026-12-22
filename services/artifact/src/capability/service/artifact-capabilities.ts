import { createHash } from "node:crypto";
import {
  deploymentCapabilitiesProblem,
  type ArtifactCapability,
} from "@everything/artifact-contracts";
import type {
  ArtifactCapabilities,
  CapabilityEnvironment,
  CapabilityOwner,
  CapabilityProvider,
  CapabilitySecrets,
} from "../interface/artifact-capabilities.js";

/** Coordinate independently provisioned capabilities without exposing their credentials to workloads. */
export class ProvisionedArtifactCapabilities implements ArtifactCapabilities {
  // ===========================================
  // Construction
  // ===========================================

  /** Bind capability providers and the app-scoped credential store. */
  constructor(
    private readonly providers: readonly CapabilityProvider[],
    private readonly secrets: CapabilitySecrets,
  ) {}

  // ===========================================
  // Operations
  // ===========================================

  /**
   * Reconcile every provider, hashing environment changes so restored credentials roll the pod. A
   * provider's credentials are accepted only once their Secret is written, before the workload runs.
   */
  async reconcile(
    owner: CapabilityOwner,
    enabled: readonly ArtifactCapability[],
  ): Promise<CapabilityEnvironment> {
    const secretNames: string[] = [];
    const fingerprint = createHash("sha256");
    // Thread resets use the existing Everything API client without another environment or Secret.
    const problem = deploymentCapabilitiesProblem(enabled);
    if (problem) throw new Error(problem);
    for (const name of enabled)
      if (
        name !== "teammate-thread-reset" &&
        !this.providers.some((provider) => provider.name === name)
      )
        throw new Error("Unsupported app capability");
    for (const provider of this.providers) {
      if (!enabled.includes(provider.name)) {
        await this.removeProvider(owner, provider);
        continue;
      }
      const values = await provider.ensure(owner);
      secretNames.push(
        await this.secrets.write(owner.id, provider.name, values),
      );
      await provider.activate?.(owner);
      fingerprint.update(
        JSON.stringify([
          provider.name,
          Object.entries(values).sort(([a], [b]) => a.localeCompare(b)),
        ]),
      );
    }
    return {
      secretNames,
      fingerprint: secretNames.length ? fingerprint.digest("hex") : null,
    };
  }

  /** Revoke external clients before deleting their stored credentials. */
  async remove(owner: CapabilityOwner): Promise<void> {
    for (const provider of this.providers)
      await this.removeProvider(owner, provider);
  }

  /** Stop accepting every provider's credentials before a deletion's fallible cleanup. */
  async withdraw(owner: CapabilityOwner): Promise<void> {
    for (const provider of this.providers) await provider.withdraw?.(owner);
  }

  /** Ask every provider, enabled or not, whether the app may run. */
  async admit(owner: CapabilityOwner): Promise<void> {
    for (const provider of this.providers) await provider.admit?.(owner);
  }

  // ===========================================
  // Cleanup
  // ===========================================

  /** Leave the Secret available for retry until external revocation succeeds. */
  private async removeProvider(
    owner: CapabilityOwner,
    provider: CapabilityProvider,
  ): Promise<void> {
    await provider.remove(owner);
    await this.secrets.remove(owner.id, provider.name);
  }
}
