import type { ProviderCredential } from "../model/stored-provider.js";

/** Renewal and sign-out for a connection made by signing in to a plan. */
export interface SignInSession {
  /** Refresh near expiry; callers persist the returned tokens before further requests. */
  refresh(credential: ProviderCredential): Promise<ProviderCredential>;
  /** Revoke the renewable session, returning false if revocation could not be confirmed. */
  revoke(credential: ProviderCredential): Promise<boolean>;
}
