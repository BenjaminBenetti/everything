import { jwtVerify, type JWTVerifyGetKey } from "jose";
import type { TokenVerifier } from "../interface/token-verifier.js";
import type { Identity } from "../model/identity.js";

/**
 * Service-owned authorization policy, applied only after all token checks succeed. It may look the
 * caller up elsewhere; whatever it throws, or a promise it rejects, refuses the token.
 */
export type AccessTokenIdentityResolver = (
  identity: Identity,
  claims: Readonly<Record<string, unknown>>,
) => Identity | Promise<Identity>;

/**
 * Validates Keycloak access tokens against a trusted issuer, audience, and signing keys. With more
 * than one audience, a token needs at least one of them, and the resolver decides what each means.
 */
export class AccessTokenVerifier implements TokenVerifier {
  // ===========================================
  // Construction
  // ===========================================

  /** Bind the verifier to the configured trust boundary. */
  constructor(
    private readonly keys: JWTVerifyGetKey,
    private readonly issuer: string,
    private readonly audience: string | readonly string[],
    private readonly resolveIdentity?: AccessTokenIdentityResolver,
  ) {}

  // ===========================================
  // Operations
  // ===========================================

  /** Reject expired, incorrectly signed, wrong-audience, and non-access tokens. */
  async verify(token: string): Promise<Identity> {
    const { payload } = await jwtVerify(token, this.keys, {
      issuer: this.issuer,
      audience:
        typeof this.audience === "string" ? this.audience : [...this.audience],
      algorithms: ["RS256"],
      requiredClaims: ["sub", "exp", "iat", "iss", "aud"],
      clockTolerance: 5,
    });
    if (!payload.sub || payload.typ !== "Bearer")
      throw new Error("Expected a Keycloak access token");
    const identity = { subject: payload.sub };
    return this.resolveIdentity
      ? await this.resolveIdentity(identity, payload)
      : identity;
  }
}
