import type { Identity } from "@everything/security/identity";
import type { KeycloakTokenConfiguration } from "@everything/security/keycloak";
import {
  everythingAppAudience,
  everythingAppClaims,
  everythingAppClientId,
  everythingAppClientPrefix,
  everythingAppIdOf,
  type AppBackendClient,
  type AppClientIdentity,
  type AppClientResolution,
} from "@everything/artifact-contracts/everything-api";

/** The protected API keeps the original service account for operations that recheck app identity. */
export interface ApiIdentity extends Identity {
  readonly appClient?: AppBackendClient;
}

/** Where Everything learns which app and owner a scoped app client acts for: the artifact service. */
export interface AppClientLookup {
  /** The app and owner of an active binding matching the token exactly; undefined when none does. */
  resolveAppClient(
    identity: AppClientIdentity,
  ): Promise<AppClientResolution | undefined>;
}

/** Resolve provisioned app tokens to their owner only after signature, issuer, and audience checks. */
export function appIdentity(
  identity: Identity,
  claims: Readonly<Record<string, unknown>>,
): Identity {
  const owner = claims[everythingAppClaims.owner];
  const app = claims[everythingAppClaims.app];
  const client = claims.azp;
  const appClient =
    typeof client === "string" && client.startsWith(everythingAppClientPrefix);
  if (!appClient && owner === undefined && app === undefined) return identity;
  if (
    typeof owner !== "string" ||
    !owner.trim() ||
    typeof app !== "string" ||
    client !== everythingAppClientId(app)
  )
    throw new Error("Invalid app identity");
  return { subject: owner, app };
}

/**
 * Resolve verified access tokens by their audience, without ever letting one kind fall back to the
 * other. A token for the app client audience is a scoped app client's: it must carry that audience
 * alone, no signed app claims, and an app client as its authorized party, and it acts for an owner
 * only while the artifact service resolves its issuer, client, and subject to a current binding. A
 * token from any other client that carries the audience, for example through a client scope linked to
 * it by hand, has no binding and is refused. Any other token is resolved exactly as before, by
 * appIdentity.
 */
export function appClientIdentity(
  lookup: AppClientLookup,
): NonNullable<KeycloakTokenConfiguration["resolveIdentity"]> {
  return async (identity, claims): Promise<ApiIdentity> => {
    // Only the verifier supplies these facts. A token cannot assert a permission or choose a client kind.
    const backend = (
      kind: AppBackendClient["kind"],
      owner: Identity,
    ): ApiIdentity =>
      typeof claims.iat === "number" && Number.isSafeInteger(claims.iat)
        ? {
            ...owner,
            appClient: {
              kind,
              subject: identity.subject,
              issuedAt: claims.iat,
            },
          }
        : owner;
    const audiences =
      typeof claims.aud === "string"
        ? [claims.aud]
        : Array.isArray(claims.aud)
          ? (claims.aud as unknown[])
          : [];
    if (!audiences.includes(everythingAppAudience)) {
      const resolved = appIdentity(identity, claims);
      return resolved.app ? backend("mapped", resolved) : resolved;
    }
    const appId = everythingAppIdOf(claims.azp);
    if (
      audiences.length !== 1 ||
      !appId ||
      typeof claims.iss !== "string" ||
      claims[everythingAppClaims.owner] !== undefined ||
      claims[everythingAppClaims.app] !== undefined
    )
      throw new Error("Invalid app identity");
    const resolved = await lookup.resolveAppClient({
      issuer: claims.iss,
      clientId: everythingAppClientId(appId),
      subject: identity.subject,
    });
    if (!resolved || resolved.appId !== appId || !resolved.ownerId.trim())
      throw new Error("Invalid app identity");
    return backend("scoped", {
      subject: resolved.ownerId,
      app: resolved.appId,
    });
  };
}
