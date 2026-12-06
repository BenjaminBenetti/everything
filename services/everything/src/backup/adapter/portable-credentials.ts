import {
  apiKeyProviderIds,
  signInProviderIds,
} from "@everything/provider-contracts";
import type { SecretCipher } from "@everything/security/session-cipher";

/** Storage columns read from the frozen Everything database. Extra metadata travels unchanged. */
export interface KeyRow {
  type: string;
  encrypted_material: string;
  deleted_at: string | null;
}
export interface ProviderRow {
  owner_id: string;
  provider: string;
  encrypted_credential: string;
  encrypted_pending: string | null;
  configured: boolean;
}

/** Re-encrypt durable owner credentials using the installation and archive ciphers in turn.
 * Both production ciphers use SessionCipher. Neither installation encryption key travels with the file. */
export async function transferKey<T extends KeyRow>(
  row: T,
  source: SecretCipher,
  destination: SecretCipher,
): Promise<T> {
  if (row.type !== "ssh" && row.type !== "generic")
    throw new Error("Unsupported saved key type.");
  if (row.deleted_at !== null) {
    if (row.type !== "generic" || row.encrypted_material !== "")
      throw new Error("Invalid saved key tombstone.");
    return row;
  }
  return {
    ...row,
    encrypted_material: await destination.seal(
      await source.open(row.encrypted_material),
    ),
  };
}

/** Keep API keys bound to stable owner and provider IDs. Plan sign-ins, such as ChatGPT's and
 * Grok's, and their pending grants become an empty, disconnected record without ever opening or
 * copying the source OAuth tokens. */
export async function transferProvider<T extends ProviderRow>(
  row: T,
  source: SecretCipher,
  destination: SecretCipher,
): Promise<T> {
  let value: { apiKey?: string } = {};
  const reconnect = (signInProviderIds as readonly string[]).includes(
    row.provider,
  );
  if (!reconnect) {
    if (!(apiKeyProviderIds as readonly string[]).includes(row.provider))
      throw new Error("Unsupported provider connection.");
    const envelope =
      !row.configured && row.encrypted_credential === ""
        ? { ownerId: row.owner_id, provider: row.provider, value: {} }
        : JSON.parse(await source.open(row.encrypted_credential));
    if (
      envelope.ownerId !== row.owner_id ||
      envelope.provider !== row.provider ||
      !envelope.value ||
      typeof envelope.value !== "object" ||
      Array.isArray(envelope.value) ||
      Object.keys(envelope.value).some((k) => k !== "apiKey") ||
      (row.configured && typeof envelope.value.apiKey !== "string")
    )
      throw new Error(
        "The provider credential does not match its saved record.",
      );
    if (envelope.value.apiKey !== undefined) {
      if (typeof envelope.value.apiKey !== "string")
        throw new Error("Unsupported provider credential.");
      value = { apiKey: envelope.value.apiKey };
    }
  }
  return {
    ...row,
    encrypted_credential: await destination.seal(
      JSON.stringify({ ownerId: row.owner_id, provider: row.provider, value }),
    ),
    encrypted_pending: null,
    verified_at: null,
    last_checked_at: null,
    verification_error: null,
    ...(reconnect ? { configured: false, account: null } : {}),
  };
}
