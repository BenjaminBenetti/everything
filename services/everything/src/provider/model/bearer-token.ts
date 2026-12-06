import {
  isSignInProvider,
  type ProviderId,
} from "@everything/provider-contracts";
import type { ProviderCredential } from "./stored-provider.js";

/** The token a connection authenticates with: a signed-in plan's access token, or an API key. */
export function bearerToken(
  provider: ProviderId,
  credential: ProviderCredential,
): string {
  return (
    (isSignInProvider(provider) ? credential.accessToken : credential.apiKey) ??
    ""
  );
}
