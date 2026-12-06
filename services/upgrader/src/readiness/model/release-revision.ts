/** The one Helm status of a revision whose upgrade, install, or rollback has finished. */
const committedStatus = "deployed";

/**
 * Whether `helm history --max 1 --output json` names a committed revision of the expected chart:
 * exactly one revision, `deployed`, whose chart is `<name>-<version>` of this upgrader's own chart.
 * A revision still pending, failed, superseded, or one a rollback restored from an older chart is not.
 */
export function isCommittedRevision(
  output: string,
  expectedChart: string,
): boolean {
  let revisions: unknown;
  try {
    revisions = JSON.parse(output);
  } catch {
    return false;
  }
  if (!Array.isArray(revisions) || revisions.length !== 1) return false;
  const [latest] = revisions as unknown[];
  if (typeof latest !== "object" || latest === null) return false;
  const { revision, status, chart } = latest as Record<string, unknown>;
  return (
    Number.isSafeInteger(revision) &&
    (revision as number) > 0 &&
    status === committedStatus &&
    chart === expectedChart
  );
}
