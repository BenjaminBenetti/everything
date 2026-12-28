import type { ReadbackScope } from "../model/listening-configuration.js";

/** Keep accounts and both kinds of chat separate, even for identical or punctuated IDs. */
export function listeningKey(owner: string, scope: ReadbackScope): string {
  const parts =
    "agentId" in scope
      ? [owner, "agent", scope.agentId]
      : [owner, "channel", scope.channelId];
  return "everything-readback-listening:" + JSON.stringify(parts);
}

/** The only stored value is a comparison token. Never restore a voice or a roster from storage. */
export async function listeningFingerprint(key: string, configuration: string) {
  try {
    const bytes = new TextEncoder().encode(
      JSON.stringify([key, configuration]),
    );
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return (
      "v1:" +
      Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("")
    );
  } catch {
    // Without a reliable comparison, allow manual listening only.
    return null;
  }
}

/** Store only successful opt-ins. A failed removal must still override an older value in this tab. */
export class ListeningPreferences {
  private readonly fallback = new Map<string, string | null>();

  constructor(
    private readonly storage: () => Pick<
      Storage,
      "getItem" | "setItem" | "removeItem"
    > = () => window.localStorage,
  ) {}

  read(key: string): string | null {
    if (this.fallback.has(key)) return this.fallback.get(key) ?? null;
    try {
      const value = this.storage().getItem(key);
      return value && /^v1:[0-9a-f]{64}$/.test(value) ? value : null;
    } catch {
      return null;
    }
  }

  write(key: string, fingerprint: string | null): void {
    try {
      const storage = this.storage();
      if (fingerprint) storage.setItem(key, fingerprint);
      else storage.removeItem(key);
      if (storage.getItem(key) === fingerprint) {
        this.fallback.delete(key);
        return;
      }
    } catch {
      // Some browsers deny reads even if the write appeared to succeed.
    }
    this.fallback.set(key, fingerprint);
  }
}

export const listeningPreferences = new ListeningPreferences();
