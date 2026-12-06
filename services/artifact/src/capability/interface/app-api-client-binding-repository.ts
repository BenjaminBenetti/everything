import type {
  AppClientIdentity,
  AppClientResolution,
} from "@everything/artifact-contracts/everything-api";
import type { Repository } from "@everything/persistence/repository";
import type { WithinArtifactScope } from "../../artifact/interface/artifact-repository.js";
import type { AppApiClientBinding } from "../model/app-api-client-binding.js";

/**
 * Persistence boundary for app API client bindings, one per app. Every change to a generation is
 * conditional on its number and state, so a step for an older generation changes nothing.
 */
export interface AppApiClientBindingRepository extends Repository<
  AppApiClientBinding,
  WithinArtifactScope
> {
  /** The app's binding, if it has one. */
  find(scope: WithinArtifactScope): Promise<AppApiClientBinding | undefined>;
  /** Record a pending first generation, under a reserved Keycloak ID, for an app with no binding. */
  reserve(
    scope: WithinArtifactScope,
    keycloakId: string,
  ): Promise<AppApiClientBinding>;
  /**
   * Replace a revoked generation with a pending one under a new Keycloak ID, with no subject yet.
   * Undefined when the generation is no longer the app's revoked one.
   */
  renew(
    scope: WithinArtifactScope,
    generation: number,
    keycloakId: string,
  ): Promise<AppApiClientBinding | undefined>;
  /** Record the checked subject of a pending generation; false when it moved on or has another. */
  pin(
    scope: WithinArtifactScope,
    generation: number,
    subject: string,
  ): Promise<boolean>;
  /** Make a pending generation with a subject active; false when it moved on. */
  activate(scope: WithinArtifactScope, generation: number): Promise<boolean>;
  /** Stop the app's client from being accepted, unless the app is being deleted. */
  revoke(scope: WithinArtifactScope): Promise<void>;
  /**
   * Stop it from being accepted or provisioned again, because the app is being deleted. An app with
   * no binding gets a deletion record with no client, so a deletion that fails part way can't be
   * followed by a first grant. The record goes only with the app's own record.
   */
  markDeleting(scope: WithinArtifactScope): Promise<void>;
  /** Forget a revoked generation once its client is gone; deletion records are kept. */
  discard(scope: WithinArtifactScope, generation: number): Promise<void>;
}

/** Decide, from committed records only, which app and owner an app client's token acts for. */
export interface AppClientResolutions {
  /**
   * The app and owner, only when an active binding matches the client and subject exactly and the
   * app's live deployment enables the Everything API; otherwise undefined.
   */
  resolve(
    identity: AppClientIdentity,
  ): Promise<AppClientResolution | undefined>;
}
