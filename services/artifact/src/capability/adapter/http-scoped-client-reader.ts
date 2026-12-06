import { scopedAppClientProtocol } from "@everything/artifact-contracts/everything-api";
import type { ScopedClientReader } from "../interface/app-api-readiness.js";

/** Bytes of a support answer read before it is refused; the answer is a few bytes of JSON. */
const maxAnswerBytes = 1024;

/**
 * Ask a cluster-internal service, at a fixed configured URL, which scoped app client protocol it
 * runs. The request carries no credential, and any answer but the supported version is a no.
 */
export class HttpScopedClientReader implements ScopedClientReader {
  /** Bind the service's support URL; timeouts are fixed and short. */
  constructor(
    private readonly url: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly timeoutMs = 5000,
  ) {}

  /** True only for a 200 answer of exactly `{"scopedAppClients": <supported version>}`. */
  async supports(): Promise<boolean> {
    try {
      const response = await this.fetcher(this.url, {
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: { Accept: "application/json" },
      });
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        return false;
      }
      const parts: Uint8Array[] = [];
      let size = 0;
      for await (const part of response.body) {
        size += part.length;
        if (size > maxAnswerBytes) return false;
        parts.push(part);
      }
      const answer = JSON.parse(
        Buffer.concat(parts).toString("utf8"),
      ) as unknown;
      return (
        typeof answer === "object" &&
        answer !== null &&
        !Array.isArray(answer) &&
        Object.keys(answer).length === 1 &&
        (answer as { scopedAppClients?: unknown }).scopedAppClients ===
          scopedAppClientProtocol
      );
    } catch {
      return false;
    }
  }
}
