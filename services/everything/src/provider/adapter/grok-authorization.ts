import type { OidcIdentityVerifier } from "@everything/security/oidc";
import type {
  DeviceSignInPoll,
  GrokAuthorization,
} from "../interface/grok-authorization.js";
import type {
  PendingDeviceAuthorization,
  ProviderCredential,
} from "../model/stored-provider.js";
import {
  ProviderAuthorizationError,
  ProviderSignInDeclinedError,
  ProviderSignInExpiredError,
} from "../error/provider-errors.js";

/**
 * xAI's public device-code client and the scopes a SuperGrok or X Premium sign-in grants to coding
 * tools, the same registration Pi signs in with. Its endpoints are listed at
 * https://auth.x.ai/.well-known/openid-configuration.
 */
const clientId = "b1a00492-073a-47ea-816f-4c329264a828";
const scope = "openid profile email offline_access grok-cli:access api:access";
const deviceEndpoint = "https://auth.x.ai/oauth2/device/code";
const tokenEndpoint = "https://auth.x.ai/oauth2/token";
const revocationEndpoint = "https://auth.x.ai/oauth2/revoke";
const deviceGrant = "urn:ietf:params:oauth:grant-type:device_code";

// Renew well before expiry so a long teammate turn doesn't start with a token about to lapse.
const refreshMarginMs = 5 * 60_000;
const defaultLifetimeSeconds = 3600;
// RFC 8628 polls every five seconds unless the server says otherwise, and slows by five on request.
const defaultIntervalSeconds = 5;
const slowDownSeconds = 5;
const requestTimeoutMs = 15_000;

/** The parsed result of one form request to xAI's authorization server. */
interface FormResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly body: Record<string, unknown>;
}

/** Sign in to Grok with xAI's device flow: the owner approves a short code on x.ai in any browser. */
export class XaiGrokAuthorization implements GrokAuthorization {
  // ===========================================
  // Construction
  // ===========================================

  /** Verify xAI ID tokens with xAI's keys; transport is replaceable for tests. */
  constructor(
    private readonly identity: OidcIdentityVerifier,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  // ===========================================
  // Authorization lifecycle
  // ===========================================

  /** Request a code and keep the device code private to the server. */
  async begin() {
    let response: FormResponse;
    try {
      response = await this.post(deviceEndpoint, {
        client_id: clientId,
        scope,
        referrer: "everything",
      });
    } catch {
      throw new ProviderAuthorizationError(
        "Everything could not reach xAI to start sign-in. Try again shortly.",
      );
    }
    const { body } = response;
    const deviceCode = text(body.device_code);
    const userCode = text(body.user_code);
    const verificationUri =
      secureAddress(body.verification_uri_complete) ??
      secureAddress(body.verification_uri);
    const lifetime = positive(body.expires_in);
    if (
      !response.ok ||
      !deviceCode ||
      !userCode ||
      !verificationUri ||
      !lifetime
    )
      throw new ProviderAuthorizationError(
        "xAI could not start a sign-in. Try again shortly.",
      );
    const intervalSeconds = positive(body.interval) ?? defaultIntervalSeconds;
    const now = Date.now();
    const pending: PendingDeviceAuthorization = {
      deviceCode,
      intervalSeconds,
      expiresAt: now + lifetime * 1000,
      nextPollAt: now + intervalSeconds * 1000,
    };
    return {
      pending,
      authorization: {
        userCode,
        verificationUri,
        expiresAt: new Date(pending.expiresAt).toISOString(),
        intervalSeconds,
      },
    };
  }

  /**
   * Claim tokens once the owner approves. Waiting, slowing down, and transient failures keep the
   * attempt; a declined, expired, or refused attempt ends it.
   */
  async poll(pending: PendingDeviceAuthorization): Promise<DeviceSignInPoll> {
    const now = Date.now();
    if (pending.expiresAt <= now) throw new ProviderSignInExpiredError();
    if (pending.nextPollAt > now) return { status: "pending", pending };
    /** Keep waiting, polling next after the given interval. */
    const wait = (intervalSeconds: number): DeviceSignInPoll => ({
      status: "pending",
      pending: {
        ...pending,
        intervalSeconds,
        nextPollAt: Date.now() + intervalSeconds * 1000,
      },
    });
    let response: FormResponse;
    try {
      response = await this.post(tokenEndpoint, {
        grant_type: deviceGrant,
        client_id: clientId,
        device_code: pending.deviceCode,
      });
    } catch {
      return wait(pending.intervalSeconds);
    }
    if (response.ok) {
      const credential = this.credentials(response.body);
      return {
        status: "complete",
        credential,
        account: await this.account(response.body),
      };
    }
    const error = response.body.error;
    if (error === "authorization_pending") return wait(pending.intervalSeconds);
    if (error === "slow_down")
      return wait(
        positive(response.body.interval) ??
          pending.intervalSeconds + slowDownSeconds,
      );
    if (error === "access_denied" || error === "authorization_denied")
      throw new ProviderSignInDeclinedError();
    if (error === "expired_token") throw new ProviderSignInExpiredError();
    if (response.status >= 500) return wait(pending.intervalSeconds);
    throw new ProviderAuthorizationError();
  }

  /** Rotate the token set near expiry; xAI may keep the same refresh token. */
  async refresh(saved: ProviderCredential): Promise<ProviderCredential> {
    if (!saved.accessToken || !saved.refreshToken)
      throw new ProviderAuthorizationError(
        "Sign in to Grok again to continue.",
      );
    if ((saved.expiresAt ?? 0) > Date.now() + refreshMarginMs) return saved;
    const response = await this.post(tokenEndpoint, {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: saved.refreshToken,
    });
    if (response.status >= 400 && response.status < 500)
      throw new ProviderAuthorizationError(
        "Your Grok sign-in has ended. Sign in again to continue.",
      );
    if (!response.ok) throw new Error("xAI could not renew the sign-in");
    return { ...saved, ...this.credentials(response.body, saved.refreshToken) };
  }

  /** Clear local tokens even if a remote revocation cannot be confirmed. */
  async revoke(saved: ProviderCredential): Promise<boolean> {
    if (!saved.refreshToken) return true;
    try {
      const response = await this.post(revocationEndpoint, {
        token: saved.refreshToken,
        token_type_hint: "refresh_token",
        client_id: clientId,
      });
      return response.status === 200;
    } catch {
      return false;
    }
  }

  // ===========================================
  // Token validation
  // ===========================================

  /** Send public-client grants only to xAI, with a bounded request and no logged body. */
  private async post(
    address: string,
    fields: Record<string, string>,
  ): Promise<FormResponse> {
    const response = await this.fetcher(address, {
      method: "POST",
      headers: { accept: "application/json" },
      body: new URLSearchParams(fields),
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = {};
    }
    return {
      ok: response.ok,
      status: response.status,
      body:
        body && typeof body === "object" && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : {},
    };
  }

  /** Require a bearer access token and a refresh token before saving a grant. */
  private credentials(
    data: Record<string, unknown>,
    previousRefreshToken?: string,
  ): ProviderCredential {
    const accessToken = text(data.access_token);
    const refreshToken = text(data.refresh_token) ?? previousRefreshToken;
    const tokenType = data.token_type;
    if (
      !accessToken ||
      (tokenType !== undefined &&
        (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer"))
    )
      throw new ProviderAuthorizationError();
    if (!refreshToken)
      throw new ProviderAuthorizationError(
        "Allow offline access so your Grok connection can be saved.",
      );
    const lifetime =
      data.expires_in === undefined
        ? defaultLifetimeSeconds
        : positive(data.expires_in);
    if (!lifetime) throw new ProviderAuthorizationError();
    return {
      accessToken,
      refreshToken,
      expiresAt: Date.now() + lifetime * 1000,
    };
  }

  /** Name the signed-in account from a verified ID token, when xAI issues one. */
  private async account(data: Record<string, unknown>): Promise<string> {
    if (data.id_token === undefined) return "xAI account";
    if (typeof data.id_token !== "string")
      throw new ProviderAuthorizationError();
    try {
      const account = await this.identity.verify(data.id_token, clientId);
      return account.email ?? "xAI account";
    } catch {
      throw new ProviderAuthorizationError();
    }
  }
}

// ===========================================
// Response fields
// ===========================================

/** A non-empty string field, or undefined. */
function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A positive, finite number of seconds, or undefined. */
function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

/** An HTTPS address the owner can be sent to, or undefined for anything else. */
function secureAddress(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}
