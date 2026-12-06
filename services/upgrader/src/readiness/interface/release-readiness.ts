/**
 * Whether the release this upgrader belongs to is committed: its latest revision is deployed with the
 * chart version this upgrader was installed with. A pending, failed, or rolled-back revision is not.
 */
export interface ReleaseReadiness {
  /** True only on a definite committed answer; every failure is false. */
  committed(): Promise<boolean>;
}
