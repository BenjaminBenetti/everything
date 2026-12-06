import { createRemoteJWKSet } from "jose";
import type { TokenVerifier } from "../interface/token-verifier.js";
import {
  AccessTokenVerifier,
  type AccessTokenIdentityResolver,
} from "../service/access-token-verifier.js";

/** Trust configuration supplied by each service consuming Keycloak access tokens. */
export interface KeycloakTokenConfiguration {
  readonly issuer: string;
  /** The audience a token must carry, or several, of which it must carry at least one. */
  readonly audience: string | readonly string[];
  readonly jwksUrl: string;
  /** Optional service policy for resolving a verified caller's effective identity. */
  readonly resolveIdentity?: AccessTokenIdentityResolver;
}

/** Create a verifier with cached signing keys and the service's explicit trust boundary. */
export function createKeycloakTokenVerifier(
  configuration: KeycloakTokenConfiguration,
): TokenVerifier {
  httpUrl(configuration.issuer, "issuer");
  const jwksUrl = httpUrl(configuration.jwksUrl, "JWKS URL");
  const audiences =
    typeof configuration.audience === "string"
      ? [configuration.audience]
      : configuration.audience;
  if (
    !audiences.length ||
    audiences.some((audience) => !audience.trim()) ||
    new Set(audiences).size !== audiences.length
  )
    throw new Error("Each access-token audience must be distinct and set");
  return new AccessTokenVerifier(
    createRemoteJWKSet(jwksUrl),
    configuration.issuer,
    configuration.audience,
    configuration.resolveIdentity,
  );
}

/** Parse an authentication endpoint; transport security is provided by the cluster, not required here. */
function httpUrl(value: string, label: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error(`The ${label} must be an HTTP or HTTPS URL`);
  return url;
}
