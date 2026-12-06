/** Bounds on one program run whose output is read. */
export interface OutputLimits {
  /** The program is killed, and the run fails, after this long. */
  readonly timeoutMs: number;
  /** The program is killed, and the run fails, once its standard output exceeds this. */
  readonly maxBytes: number;
}

/** Runs programs without a shell, so arguments are never interpreted, and returns their output. */
export interface OutputRunner {
  /**
   * Run a program to completion and resolve with its standard output; reject when it fails, runs too
   * long, or prints too much. Its error output is discarded, never kept, logged, or returned.
   */
  output(
    program: string,
    args: readonly string[],
    limits: OutputLimits,
  ): Promise<string>;
}
