import type {
  ArtifactCapability,
  ProvisionedCapability,
} from "@everything/artifact-contracts";

/** Stable identity needed by capability providers, independent of artifact persistence. */
export interface CapabilityOwner {
  readonly id: string;
  readonly ownerId: string;
}

/** One backend capability with its own provisioning and cleanup policy. */
export interface CapabilityProvider {
  readonly name: ProvisionedCapability;
  /** Provision the capability and return the variables kept in its Kubernetes Secret. */
  ensure(owner: CapabilityOwner): Promise<Readonly<Record<string, string>>>;
  /** Remove the capability's external resources. */
  remove(owner: CapabilityOwner): Promise<void>;
  /** Start accepting what ensure provisioned, now that its Secret is written; optional. */
  activate?(owner: CapabilityOwner): Promise<void>;
  /**
   * Stop accepting the capability's credentials before the app is deleted, so that a deletion that
   * fails part way can't be undone by a later reconciliation; optional.
   */
  withdraw?(owner: CapabilityOwner): Promise<void>;
  /**
   * Refuse to run an app this capability is deleting, whether or not its release enables the
   * capability; optional.
   */
  admit?(owner: CapabilityOwner): Promise<void>;
}

/** Credentials are written only to app-owned Kubernetes Secrets. */
export interface CapabilitySecrets {
  /** Write a capability's environment and return its Secret name. */
  write(
    appId: string,
    capability: ProvisionedCapability,
    values: Readonly<Record<string, string>>,
  ): Promise<string>;
  /** Delete a capability's Secret if it exists. */
  remove(appId: string, capability: ProvisionedCapability): Promise<void>;
}

/** References and change detection, without credential values, passed to workload generation. */
export interface CapabilityEnvironment {
  readonly secretNames: readonly string[];
  readonly fingerprint: string | null;
}

/** Capability lifecycle consumed by workload reconciliation. */
export interface ArtifactCapabilities {
  /** Provision requested capabilities and remove capabilities no longer requested. */
  reconcile(
    owner: CapabilityOwner,
    enabled: readonly ArtifactCapability[],
  ): Promise<CapabilityEnvironment>;
  /** Remove every capability belonging to a deleted app. */
  remove(owner: CapabilityOwner): Promise<void>;
  /** Stop accepting every capability's credentials of an app about to be deleted. */
  withdraw(owner: CapabilityOwner): Promise<void>;
  /** Refuse to run an app any capability is deleting, before anything is provisioned for it. */
  admit(owner: CapabilityOwner): Promise<void>;
}
