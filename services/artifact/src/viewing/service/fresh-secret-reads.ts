import { appSecretReadTimeout } from "../config/app-sockets.js";
import { AppResponseBlockedError } from "../error/app-response-blocked-error.js";
import type {
  ArtifactResponseSecrets,
  ResponseSecretOwner,
} from "../interface/artifact-response-secrets.js";

/** `lookup`'s result, or a failure once it has taken `timeout` milliseconds. */
function within<T>(lookup: Promise<T>, timeout: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new AppResponseBlockedError()),
      timeout,
    ).unref();
  });
  return Promise.race([lookup, expired]).finally(() => clearTimeout(timer));
}

/**
 * Credential lookups that start after their callers ask, shared by every caller waiting on the same
 * app release. Each read resolves with a lookup that began no earlier than the read, so it reflects
 * every credential provisioned or rotated before that moment. While one lookup for a release runs,
 * every caller that asks joins the single lookup that follows it, so a release has at most one lookup
 * running and one waiting, however many sockets ask. A failed lookup rejects every caller sharing it,
 * and so does one that takes longer than its time limit, after which the next lookup can begin.
 */
export class FreshSecretReads implements ArtifactResponseSecrets {
  // ===========================================
  // State
  // ===========================================

  /** The running lookup of each release, and the one that starts after it. */
  private readonly lookups = new Map<
    string,
    { running: Promise<unknown>; next?: Promise<readonly string[]> }
  >();

  // ===========================================
  // Construction
  // ===========================================

  /** Share lookups made through `secrets`, each failing after `timeout` milliseconds. */
  constructor(
    private readonly secrets: ArtifactResponseSecrets,
    private readonly timeout = appSecretReadTimeout,
  ) {}

  // ===========================================
  // Operations
  // ===========================================

  /** The app's credentials from a lookup that begins after this call. */
  read(artifact: ResponseSecretOwner): Promise<readonly string[]> {
    const key = `${artifact.id}:${artifact.liveDeployment}`;
    const current = this.lookups.get(key);
    if (!current) return this.start(key, artifact);
    // The running lookup began before this call, so the caller waits for the next one.
    current.next ??= current.running.then(
      () => this.start(key, artifact),
      () => this.start(key, artifact),
    );
    return current.next;
  }

  // ===========================================
  // Lookups
  // ===========================================

  /** Begin the release's lookup now, as its running one. */
  private start(
    key: string,
    artifact: ResponseSecretOwner,
  ): Promise<readonly string[]> {
    const running = within(this.secrets.read(artifact), this.timeout);
    const entry = { running };
    this.lookups.set(key, entry);
    const settle = (): void => {
      if (this.lookups.get(key) === entry) this.lookups.delete(key);
    };
    running.then(settle, settle);
    return running;
  }
}
