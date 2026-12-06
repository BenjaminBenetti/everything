/**
 * Whether the release this upgrader belongs to is committed: its latest revision is deployed with the
 * chart version this upgrader was installed with. A pending, failed, or rolled-back revision is not.
 */
export interface ReleaseReadiness {
  /**
   * True only on a definite committed answer for `chart`, the asker's own `<name>-<version>`, which
   * must be this upgrader's chart too; any other chart, and every failure, is false.
   */
  committed(chart: string): Promise<boolean>;
}
