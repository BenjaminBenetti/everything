import { request } from "node:https";
import type { RemoteProfile } from "../config/remote-profile.js";
import { DeploymentTargetError } from "../error/placement-errors.js";

/** Read only fixed readiness paths on the installed, mutually authenticated serving gateway. */
export async function verifyServing(
  p: RemoteProfile,
  path: "/ready" | "/api-ready" | "/token-ready" | "/database-ready",
): Promise<void> {
  try {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(
        `https://gateway.${p.servingSuffix}${path}`,
        {
          ...p.servingTls,
          rejectUnauthorized: true,
          method: "HEAD",
          signal: AbortSignal.timeout(8000),
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      req.on("error", reject);
      req.end();
    });
    if (status !== 204 && status !== 200) throw new Error();
  } catch {
    throw new DeploymentTargetError(
      path === "/ready"
        ? "Check the remote serving gateway, its private DNS and its mutual TLS credentials."
        : path === "/database-ready"
          ? "Check private connectivity from the remote app network to its app-data database."
          : "The remote serving gateway could not verify the private app API or token route.",
    );
  }
}
