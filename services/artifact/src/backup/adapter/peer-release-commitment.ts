import type { ReleaseCommitment } from "../../capability/interface/app-api-readiness.js";

/**
 * Ask the artifact service, over the release backup identity's internal channel, whether this
 * installation's release is committed. Anything but a definite yes is a no.
 */
export class PeerReleaseCommitment implements ReleaseCommitment {
  /** Bind the artifact service's internal origin and the backup identity's token. */
  constructor(
    private readonly origin: string,
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  /** True only for a 200 answer of exactly `{"committed": true}`. */
  async committed(): Promise<boolean> {
    try {
      const response = await this.fetcher(
        this.origin + "/internal/backup/v1/app-api/commitment",
        {
          method: "POST",
          headers: { authorization: "Bearer " + this.token },
          redirect: "error",
          signal: AbortSignal.timeout(20000),
        },
      );
      if (response.status !== 200) {
        await response.body?.cancel();
        return false;
      }
      const text = await response.text();
      if (text.length > 256) return false;
      const answer = JSON.parse(text) as unknown;
      return (
        typeof answer === "object" &&
        answer !== null &&
        Object.keys(answer).length === 1 &&
        (answer as { committed?: unknown }).committed === true
      );
    } catch {
      return false;
    }
  }
}
