import { spawn } from "node:child_process";
import type { OutputLimits, OutputRunner } from "../interface/output-runner.js";

/** Runs programs as child processes, keeping only bounded standard output. */
export class ProcessOutputRunner implements OutputRunner {
  /** Run the program, killing it when it runs too long or prints too much. */
  output(
    program: string,
    args: readonly string[],
    { timeoutMs, maxBytes }: OutputLimits,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(program, args, {
        // Error output can name the cluster or the release's records; it is never read.
        stdio: ["ignore", "pipe", "ignore"],
      });
      const chunks: Buffer[] = [];
      let size = 0;
      let failure: Error | undefined;
      const stop = (reason: string) => {
        failure ??= new Error(reason);
        child.kill("SIGKILL");
      };
      const timer = setTimeout(
        () => stop(`${program} ran too long`),
        timeoutMs,
      );
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) stop(`${program} printed too much`);
        else chunks.push(chunk);
      });
      child.once("error", () => stop(`${program} could not run`));
      child.once("close", (code) => {
        clearTimeout(timer);
        if (failure) reject(failure);
        else if (code !== 0) reject(new Error(`${program} failed`));
        else resolve(Buffer.concat(chunks).toString("utf8"));
      });
    });
  }
}
