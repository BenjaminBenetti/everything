import { credentialSource } from "@everything/security/fastify";
import type { FastifyRequest } from "fastify";
import type { ArtifactLibrary } from "../../artifact/interface/artifact-library.js";
import type { ApiIdentity } from "../../identity/service/app-identity.js";
import type { SessionCookie } from "../../session/handler/session-cookie.js";
import { AppThreadResetForbiddenError } from "../error/conversation-errors.js";

/** Keep browser-only controls intact. Only the main reset accepts a verified, approved app backend. */
export async function requireMainThreadReset(
  request: FastifyRequest,
  cookie: Pick<SessionCookie, "requireSignedInUser">,
  apps: Pick<ArtifactLibrary, "threadResetAllowed">,
): Promise<void> {
  const identity: ApiIdentity | null = request.identity;
  if (!identity?.app) return cookie.requireSignedInUser(request);
  if (
    credentialSource(request) !== "bearer" ||
    !identity.appClient ||
    !(await apps.threadResetAllowed(
      identity.subject,
      identity.app,
      identity.appClient,
    ))
  )
    throw new AppThreadResetForbiddenError();
}
