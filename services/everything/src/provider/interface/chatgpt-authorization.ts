import type { ProviderAuthorization } from "@everything/provider-contracts";
import type {
  PendingAuthorization,
  ProviderCredential,
} from "../model/stored-provider.js";
import type { SignInSession } from "./sign-in-session.js";

/** OAuth mechanics are independent of persistence and HTTP controllers. */
export interface ChatGptAuthorization extends SignInSession {
  /** Create a new attempt using the saved host and registration where available. */
  begin(credential: ProviderCredential): {
    credential: ProviderCredential;
    pending: PendingAuthorization;
    authorization: ProviderAuthorization;
  };
  /** Validate a callback and persist its issued registration before exchanging the code. */
  complete(
    credential: ProviderCredential,
    pending: PendingAuthorization,
    callback: string,
    retainRegistration: (credential: ProviderCredential) => Promise<void>,
  ): Promise<{ credential: ProviderCredential; account: string }>;
}
