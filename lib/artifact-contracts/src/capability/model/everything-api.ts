/** Trusted claims set only by the app client provisioner. */
export const everythingAppClaims = {
  owner: "everything_app_owner",
  app: "everything_app_id",
} as const;

/** Namespace reserved for clients provisioned for dynamic apps. */
export const everythingAppClientPrefix = "everything-app-";

/** An app UUID, as app client IDs end in. */
const appIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Derive a stable client ID from an app UUID, independent of its editable slug. */
export function everythingAppClientId(appId: string): string {
  if (!appIdPattern.test(appId)) throw new Error("Expected an app UUID");
  return `${everythingAppClientPrefix}${appId}`;
}

/** The app UUID an app client ID was derived from, or undefined when the value is not one. */
export function everythingAppIdOf(clientId: unknown): string | undefined {
  if (
    typeof clientId !== "string" ||
    !clientId.startsWith(everythingAppClientPrefix)
  )
    return undefined;
  const appId = clientId.slice(everythingAppClientPrefix.length);
  return appIdPattern.test(appId) ? appId : undefined;
}

/**
 * Audience of the access tokens of app clients provisioned without protocol mappers of their own.
 * It is the only claim the realm client scope of the same name adds. Everything accepts it only for
 * an app client the artifact service has bound to its app's current owner, never on its own.
 */
export const everythingAppAudience = "everything-app-api";

/** The realm client scope that adds everythingAppAudience; the installation creates it. */
export const everythingAppScope = everythingAppAudience;

/**
 * Version of the scoped app client protocol a service supports, as Everything reports it on
 * `GET /health/app-clients` and Keycloak's backup provider on its `capabilities` resource. The
 * artifact service gives an app its first scoped client only while both report this version.
 */
export const scopedAppClientProtocol = 1;

/** What a service reports about its support for scoped app clients. */
export interface ScopedAppClientSupport {
  readonly scopedAppClients: number;
}

/** Verified fields of an app client's access token, which the artifact service resolves. */
export interface AppClientIdentity {
  /** The token's issuer, after verification. */
  readonly issuer: string;
  /** The token's authorized party: the app client's ID. */
  readonly clientId: string;
  /** The token's subject: the app client's service account. */
  readonly subject: string;
}

/** The app a bound app client belongs to, and the owner it acts as. */
export interface AppClientResolution {
  readonly ownerId: string;
  readonly appId: string;
}

/** Verified client facts retained alongside the resolved app and owner for a thread reset check. */
export interface AppBackendClient {
  readonly kind: "mapped" | "scoped";
  /** The service account, before resolving its owner's subject. */
  readonly subject: string;
  /** Signed issue time in whole seconds. An older deployment's token must be refreshed. */
  readonly issuedAt: number;
}
