/** Credentials for one confidential app client; never included in API responses or deployment history. */
export interface AppApiClient {
  readonly clientId: string;
  readonly clientSecret: string;
}

/** A scoped app client, provisioned and checked, with the subject Keycloak signs into its tokens. */
export interface ScopedAppApiClient extends AppApiClient {
  /** ID of the client's service account, the `sub` of its access tokens. */
  readonly subject: string;
}

/** Which scoped client to provision: the app, its owner, and the identity recorded for it. */
export interface ScopedAppApiClientRequest {
  readonly appId: string;
  readonly ownerId: string;
  /** Keycloak's internal ID for the client, reserved before it is created. */
  readonly keycloakId: string;
  /** The service account already recorded for this client, which must not change; null if none. */
  readonly subject: string | null;
}

/**
 * Provision and remove the identities apps use to call Everything. Mapped clients, created before
 * Keycloak 26.8.2, carry the API audience and signed owner claims in mappers of their own. Scoped
 * clients carry no mappers: the installation's app API client scope adds only their audience, and the
 * artifact service's binding, not the token, says which owner they act for.
 */
export interface AppApiClients {
  /** Check a mapped client's current service account without repairing it or reading its secret. */
  matchesMapped(
    appId: string,
    ownerId: string,
    subject: string,
  ): Promise<boolean>;
  /**
   * Repair the app's mapped client while preserving its secret; undefined when no client has the
   * app's client ID. Any other client with that ID is refused, never adopted.
   */
  repairMapped(
    appId: string,
    ownerId: string,
  ): Promise<AppApiClient | undefined>;
  /** Check that the realm's app API client scope is exactly the one the installation creates. */
  requireAppApiScope(): Promise<void>;
  /**
   * Create, finish creating, or repair the app's scoped client under its reserved Keycloak ID, and
   * check it before returning its secret. A client under any other ID is never adopted.
   */
  provisionScoped(
    request: ScopedAppApiClientRequest,
  ): Promise<ScopedAppApiClient>;
  /** Delete the app's mapped client; an absent client succeeds. */
  removeMapped(appId: string): Promise<void>;
  /** Delete the scoped client with this Keycloak ID if it is the app's; an absent client succeeds. */
  removeScoped(appId: string, keycloakId: string): Promise<void>;
}
