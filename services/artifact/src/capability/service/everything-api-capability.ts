import { randomUUID } from "node:crypto";
import {
  everythingAppClientId,
  type AppBackendClient,
} from "@everything/artifact-contracts/everything-api";
import type { WithinArtifactScope } from "../../artifact/interface/artifact-repository.js";
import { AppApiClientDeletingError } from "../error/app-api-client-errors.js";
import type { AppApiClientBindingRepository } from "../interface/app-api-client-binding-repository.js";
import type {
  AppApiClient,
  AppApiClients,
} from "../interface/app-api-clients.js";
import type {
  CapabilityOwner,
  CapabilityProvider,
} from "../interface/artifact-capabilities.js";
import type { AppApiActivation } from "./app-api-activation.js";
import type { ScopedClientFence } from "./scoped-client-fence.js";

/** The service endpoints apps reach over the cluster network. */
export interface EverythingApiEndpoints {
  readonly apiUrl: string;
  readonly tokenUrl: string;
}

/**
 * Give an app its own client credentials for acting as its owner through the Everything API.
 *
 * Apps whose client was created with mappers of its own keep it, repaired as before and never waiting
 * for anything new. Every other app gets a scoped client: recorded in a binding before Keycloak
 * creates it, checked before its secret is used, and accepted by Everything only once the binding is
 * active. A new scoped client is given out only while AppApiActivation allows it. Revocation is
 * committed before any cleanup that can fail, and a revoked client is deleted before a new one, with
 * a new identity, is given out. An app being deleted is never given one again.
 */
export class EverythingApiCapability implements CapabilityProvider {
  readonly name = "everything-api";

  // ===========================================
  // Construction
  // ===========================================

  /** Keep client provisioning independent of Kubernetes credential storage. */
  constructor(
    private readonly clients: AppApiClients,
    private readonly bindings: Pick<
      AppApiClientBindingRepository,
      | "find"
      | "reserve"
      | "renew"
      | "pin"
      | "activate"
      | "revoke"
      | "markDeleting"
      | "discard"
    >,
    private readonly activation: Pick<
      AppApiActivation,
      "activated" | "requireIssuance"
    >,
    private readonly endpoints: EverythingApiEndpoints,
    private readonly fence: Pick<ScopedClientFence, "run">,
  ) {}

  // ===========================================
  // Operations
  // ===========================================

  /**
   * Recheck the verified service account under the app lock. A mapped token cannot follow the app
   * to a scoped binding, even one that is pending, revoked or being deleted. A scoped token never
   * falls back to a mapped client.
   */
  async currentClient(
    owner: CapabilityOwner,
    client: AppBackendClient,
  ): Promise<boolean> {
    if (!client.subject.trim()) return false;
    const binding = await this.binding(owner);
    if (client.kind === "scoped")
      return (
        binding?.state === "active" &&
        binding.clientId === everythingAppClientId(owner.id) &&
        binding.subject === client.subject
      );
    return (
      client.kind === "mapped" &&
      !binding &&
      this.clients.matchesMapped(owner.id, owner.ownerId, client.subject)
    );
  }

  /**
   * Return the four reserved environment variables for this app's backend. A scoped client's subject
   * is recorded here; it is accepted only after activate, once its Secret is written. Everything about
   * a scoped client, from reading its binding to pinning its subject, holds the fence, so a revert
   * never overlaps it.
   */
  async ensure(
    owner: CapabilityOwner,
  ): Promise<Readonly<Record<string, string>>> {
    if (!(await this.binding(owner))) {
      const mapped = await this.clients.repairMapped(owner.id, owner.ownerId);
      if (mapped) return this.environment(mapped);
    }
    return this.fence.run(() => this.ensureScoped(owner));
  }

  /** Set up the app's scoped client; its binding is read again, as it may have changed meanwhile. */
  private async ensureScoped(
    owner: CapabilityOwner,
  ): Promise<Readonly<Record<string, string>>> {
    const scope = scopeOf(owner);
    let binding = await this.binding(owner);
    if (!binding) {
      await this.activation.requireIssuance();
      binding = await this.bindings.reserve(scope, randomUUID());
    } else if (binding.state === "deleting") {
      throw new AppApiClientDeletingError();
    } else if (binding.state === "revoked") {
      // The revoked client goes first, so its secret and tokens can never be accepted again.
      await this.clients.removeScoped(owner.id, binding.keycloakId!);
      await this.activation.requireIssuance();
      binding = await this.bindings.renew(
        scope,
        binding.generation,
        randomUUID(),
      );
      if (!binding)
        throw new Error("The app's API client changed while it was replaced");
    } else if (binding.state === "pending") {
      await this.activation.requireIssuance();
    }
    const client = await this.clients.provisionScoped({
      appId: owner.id,
      ownerId: binding.ownerId,
      keycloakId: binding.keycloakId!,
      subject: binding.subject,
    });
    if (
      binding.state === "pending" &&
      !(await this.bindings.pin(scope, binding.generation, client.subject))
    )
      throw new Error("The app's API client changed while it was provisioned");
    return this.environment(client);
  }

  /** Accept a pending scoped client once its credentials are written for the app's backend. */
  async activate(owner: CapabilityOwner): Promise<void> {
    if (!(await this.activation.activated())) return;
    const scope = scopeOf(owner);
    const binding = await this.bindings.find(scope);
    if (binding?.state !== "pending") return;
    if (!(await this.bindings.activate(scope, binding.generation)))
      throw new Error("The app's API client changed before it was accepted");
  }

  /**
   * Stop accepting the app's scoped client and never set one up again; the app is being deleted. The
   * record stays until the app's own record is deleted, so a deletion that fails part way can be
   * retried but not undone. An installation that hasn't adopted scoped clients has none to withdraw.
   */
  async withdraw(owner: CapabilityOwner): Promise<void> {
    if (await this.activation.activated())
      await this.bindings.markDeleting(scopeOf(owner));
  }

  /**
   * Refuse to run an app being deleted, whether or not its live release enables the Everything API:
   * its deletion record stays until deleting it again finishes. An installation that hasn't adopted
   * scoped clients has no deletion records.
   */
  async admit(owner: CapabilityOwner): Promise<void> {
    if ((await this.binding(owner))?.state === "deleting")
      throw new AppApiClientDeletingError();
  }

  /**
   * Delete the client so it can no longer obtain access tokens. A scoped client stops being accepted
   * before its deletion is attempted. A revoked binding is forgotten once its client is gone; a
   * deletion record stays, and so does the mapped-client cleanup of an app that never had a scoped one.
   */
  async remove(owner: CapabilityOwner): Promise<void> {
    if (!(await this.binding(owner))?.keycloakId) {
      await this.clients.removeMapped(owner.id);
      return;
    }
    await this.fence.run(async () => {
      const scope = scopeOf(owner);
      const binding = await this.binding(owner);
      if (!binding?.keycloakId) return;
      await this.bindings.revoke(scope);
      await this.clients.removeScoped(owner.id, binding.keycloakId);
      await this.bindings.discard(scope, binding.generation);
    });
  }

  /** The app's binding, once the installation has adopted scoped clients. */
  private async binding(owner: CapabilityOwner) {
    return (await this.activation.activated())
      ? this.bindings.find(scopeOf(owner))
      : undefined;
  }

  // ===========================================
  // Policy
  // ===========================================

  /** The variables an app's backend receives. */
  private environment(client: AppApiClient): Readonly<Record<string, string>> {
    return {
      EVERYTHING_API_URL: this.endpoints.apiUrl,
      EVERYTHING_CLIENT_ID: client.clientId,
      EVERYTHING_CLIENT_SECRET: client.clientSecret,
      EVERYTHING_TOKEN_URL: this.endpoints.tokenUrl,
    };
  }
}

/** The scope of an app's records. */
function scopeOf(owner: CapabilityOwner): WithinArtifactScope {
  return { ownerId: owner.ownerId, artifactId: owner.id };
}
