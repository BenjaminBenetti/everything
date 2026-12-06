import type { ProviderDeviceAuthorization } from "@everything/provider-contracts";
import type {
  PendingDeviceAuthorization,
  ProviderCredential,
} from "../model/stored-provider.js";
import type { SignInSession } from "./sign-in-session.js";

/** One check of a device sign-in: still waiting, with the attempt to keep, or the tokens it issued. */
export type DeviceSignInPoll =
  | { readonly status: "pending"; readonly pending: PendingDeviceAuthorization }
  | {
      readonly status: "complete";
      readonly credential: ProviderCredential;
      readonly account: string;
    };

/** Grok's device sign-in, independent of persistence and HTTP controllers. */
export interface GrokAuthorization extends SignInSession {
  /** Ask xAI for a code to approve; the pending attempt keeps the private code that claims tokens. */
  begin(): Promise<{
    pending: PendingDeviceAuthorization;
    authorization: ProviderDeviceAuthorization;
  }>;
  /** Ask xAI at most once whether the code was approved, never before the attempt's next poll time. */
  poll(pending: PendingDeviceAuthorization): Promise<DeviceSignInPoll>;
}
