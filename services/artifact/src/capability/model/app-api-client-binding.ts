import type { OwnedEntity } from "@everything/persistence/entity";

/**
 * Where an app's scoped API client is in its life:
 *
 * - `pending`: being provisioned under a reserved Keycloak ID; never accepted.
 * - `active`: provisioned and checked; the only state whose tokens are accepted.
 * - `revoked`: the capability was turned off. Its client is deleted, and a regrant gets a new one.
 * - `deleting`: the app is being deleted; it is never provisioned again. The record stays until the
 *   app's own record is deleted with it.
 */
export type AppApiClientState = "pending" | "active" | "revoked" | "deleting";

/**
 * The artifact service's record that one Keycloak client, provisioned for an app without protocol
 * mappers of its own, acts as the app's owner. Everything accepts such a client's tokens only while
 * its record is active, matches the token's client and subject exactly, and the app's live
 * deployment enables the Everything API. It holds no secret or token.
 */
export interface AppApiClientBinding extends OwnedEntity {
  readonly artifactId: string;
  /** The client's public ID, derived from the app's UUID. */
  readonly clientId: string;
  /**
   * Keycloak's internal ID for this generation's client, reserved here before it is created; null
   * only for a deletion record of an app that never had a scoped client.
   */
  readonly keycloakId: string | null;
  /** ID of the client's service account, the subject of its tokens; null until it is checked. */
  readonly subject: string | null;
  /** Increases with each new client the app is given, so a step for an older one changes nothing. */
  readonly generation: number;
  readonly state: AppApiClientState;
}
