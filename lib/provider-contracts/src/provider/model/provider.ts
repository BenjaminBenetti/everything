/** Connection choices supported by the application, in the order they are offered. */
export const providerIds = [
  "chatgpt",
  "grok",
  "anthropic",
  "xai",
  "openai-compatible",
] as const;
export type ProviderId = (typeof providerIds)[number];

/** Connections made by signing in to a subscription plan rather than with an API key. */
export const signInProviderIds = [
  "chatgpt",
  "grok",
] as const satisfies readonly ProviderId[];
export type SignInProviderId = (typeof signInProviderIds)[number];
export type ApiKeyProviderId = Exclude<ProviderId, SignInProviderId>;

/** Whether a connection is made by signing in to a plan. */
export function isSignInProvider(
  provider: ProviderId,
): provider is SignInProviderId {
  return (signInProviderIds as readonly ProviderId[]).includes(provider);
}

/** Connections configured with an API key rather than a sign-in. */
export const apiKeyProviderIds = providerIds.filter(
  (provider): provider is ApiKeyProviderId => !isSignInProvider(provider),
);

/** Shared input bounds and intervals for connection checks and authorization. */
export const providerLimits = {
  apiKeyLength: 8192,
  addressLength: 2048,
  modelLength: 200,
  callbackLength: 16384,
  verificationIntervalMs: 24 * 60 * 60 * 1000,
  authorizationLifetimeMs: 10 * 60 * 1000,
} as const;

/** Public connection state contains neither credentials nor authorization attempts. */
export interface ProviderConnection {
  readonly provider: ProviderId;
  readonly configured: boolean;
  readonly status: "disconnected" | "unverified" | "verified" | "error";
  readonly baseUrl: string | null;
  readonly model: string | null;
  readonly account: string | null;
  readonly verifiedAt: string | null;
  readonly lastCheckedAt: string | null;
  readonly message: string | null;
}

/** API keys are write-only; omission keeps an existing key for the same address. */
export interface SaveProviderInput {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly model?: string;
}

/** A short-lived browser authorization, without OAuth credentials. */
export interface ProviderAuthorization {
  readonly url: string;
  readonly redirectUri: string;
  readonly expiresAt: string;
}

/**
 * A short-lived device sign-in: the code to approve, where to approve it, and how often to ask
 * whether it was approved. No OAuth credential is included.
 */
export interface ProviderDeviceAuthorization {
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresAt: string;
  readonly intervalSeconds: number;
}

/** One check of a device sign-in: still waiting for approval, or the connection it made. */
export type ProviderDeviceCompletion =
  | { readonly status: "pending"; readonly intervalSeconds: number }
  | { readonly status: "complete"; readonly connection: ProviderConnection };

/** Disconnect reports whether the upstream renewable session was revoked. */
export interface ProviderDisconnection {
  readonly message: string | null;
}
