/**
 * Whether the Helm release that ships scoped app clients is committed: its latest revision is
 * deployed with this chart version. Before then an upgrade can still fail and roll back to a release
 * whose Settings backup does not know the app API client table, so nothing creates it.
 */
export interface ReleaseCommitment {
  /** True only on a definite committed answer; any failure, timeout, or other answer is false. */
  committed(): Promise<boolean>;
}

/**
 * Whether a live service that reads or backs up scoped app clients runs a version that does: Everything,
 * which accepts their tokens and checks the backup's app families, or Keycloak's backup provider.
 */
export interface ScopedClientReader {
  /** True only when the service answers with the supported protocol version; otherwise false. */
  supports(): Promise<boolean>;
}
