import { readFile } from "node:fs/promises";
import type { ReleaseCommitment } from "../interface/app-api-readiness.js";

/** Where the upgrader is, and the projected token that proves this service's account to it. */
export interface UpgraderReleaseSettings {
  /** The upgrader's in-cluster URL, such as `http://upgrader:8080`. */
  readonly url: string;
  /** The service account token the kubelet projects for the upgrader's audience, re-read per request. */
  readonly tokenFile: string;
  /** The chart this service was installed with, `<name>-<version>`; only it can be committed. */
  readonly chart: string;
}

/** The header naming that chart; the upgrader compares it with its own and selects nothing by it. */
export const releaseChartHeader = "x-everything-chart";

/**
 * The upgrader runs `helm history` for at most 5 seconds after checking the token with the Kubernetes
 * API; past this the answer is treated as not committed.
 */
export const releaseReadinessTimeoutMs = 8_000;

/** The only answer this accepts is `{"committed":true}`, far smaller than this. */
const maxAnswerBytes = 1024;

/**
 * Asks the upgrader whether the Helm release is committed, with this service's own service account
 * token, which the upgrader accepts for this question alone. Every failure, including an unreadable
 * token, a timeout, a redirect, another status, or any other answer, is "not committed"; the token and
 * the answer are never logged.
 */
export class UpgraderReleaseCommitment implements ReleaseCommitment {
  /** Bind the upgrader's address and token file; the fetcher is replaceable for tests. */
  constructor(
    private readonly settings: UpgraderReleaseSettings,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  /** True only when the upgrader answers 200 with exactly `{"committed":true}`. */
  async committed(): Promise<boolean> {
    try {
      const token = (await readFile(this.settings.tokenFile, "utf8")).trim();
      if (!token) return false;
      const response = await this.fetcher(
        `${this.settings.url}/v1/release-readiness`,
        {
          method: "GET",
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/json",
            [releaseChartHeader]: this.settings.chart,
          },
          redirect: "error",
          signal: AbortSignal.timeout(releaseReadinessTimeoutMs),
        },
      );
      if (response.status !== 200) {
        await response.body?.cancel();
        return false;
      }
      return isCommittedAnswer(await boundedText(response));
    } catch {
      return false;
    }
  }
}

/** Read at most maxAnswerBytes of the answer; a longer one is refused. */
async function boundedText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxAnswerBytes) {
      await reader.cancel();
      throw new Error("The upgrader's answer is too long");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Whether the answer is an object with `committed: true` and nothing else. */
function isCommittedAnswer(text: string): boolean {
  const answer: unknown = JSON.parse(text);
  return (
    typeof answer === "object" &&
    answer !== null &&
    !Array.isArray(answer) &&
    Object.keys(answer).length === 1 &&
    (answer as Record<string, unknown>).committed === true
  );
}
