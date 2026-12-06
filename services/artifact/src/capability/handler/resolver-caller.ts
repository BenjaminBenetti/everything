import type { KeycloakTokenConfiguration } from "@everything/security/keycloak";

/**
 * Accept, after every other token check, only a token issued to the named client for itself: its
 * signed authorized party, which no request header or body can change.
 */
export function onlyClient(
  clientId: string,
): NonNullable<KeycloakTokenConfiguration["resolveIdentity"]> {
  if (!clientId.trim()) throw new Error("A trusted client ID is required");
  return (identity, claims) => {
    if (claims.azp !== clientId)
      throw new Error("The token was not issued to the trusted client");
    return identity;
  };
}
