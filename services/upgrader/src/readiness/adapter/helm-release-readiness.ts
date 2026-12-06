import type { OutputRunner } from "../interface/output-runner.js";
import type { ReleaseReadiness } from "../interface/release-readiness.js";
import { isCommittedRevision } from "../model/release-revision.js";

/** The release this upgrader belongs to, and the chart its latest revision must have. */
export interface ReadinessRelease {
  readonly name: string;
  readonly namespace: string;
  /** `<chart name>-<chart version>` of the chart this upgrader was installed with. */
  readonly expectedChart: string;
}

/** Helm is stopped after this long; it reads only the release's latest record. */
export const historyTimeoutMs = 5_000;

/** Helm's answer for one revision is far smaller; more means something else answered. */
export const historyMaxBytes = 64 * 1024;

/**
 * Reads the release's latest revision with `helm history`, with arguments fixed by configuration
 * alone. Concurrent questions share one Helm run; nothing is remembered once it ends, so each later
 * question reads the release again.
 */
export class HelmReleaseReadiness implements ReleaseReadiness {
  /** The Helm run in progress, if any. */
  private running: Promise<boolean> | undefined;

  /** Bind the release and the runner. */
  constructor(
    private readonly release: ReadinessRelease,
    private readonly runner: OutputRunner,
  ) {}

  /**
   * Whether the latest revision is deployed with this upgrader's chart, which is also the asker's;
   * false without running Helm when the asker's chart is another, and when Helm fails or says otherwise.
   */
  committed(chart: string): Promise<boolean> {
    if (chart !== this.release.expectedChart) return Promise.resolve(false);
    this.running ??= this.read().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /** Run Helm once and judge its answer. */
  private async read(): Promise<boolean> {
    const { name, namespace, expectedChart } = this.release;
    try {
      const output = await this.runner.output(
        "helm",
        [
          "history",
          name,
          "--namespace",
          namespace,
          "--max",
          "1",
          "--output",
          "json",
        ],
        { timeoutMs: historyTimeoutMs, maxBytes: historyMaxBytes },
      );
      return isCommittedRevision(output, expectedChart);
    } catch {
      return false;
    }
  }
}
