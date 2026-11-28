import { createHash } from "node:crypto";
import type { PasswordAuthentication } from "@everything/security/password-grant";
import type { SessionCredentials } from "@everything/security/browser";
import type { SessionOperations } from "../../session/interface/session-operations.js";

/** Only a local session established by human password sign-in can bind a job. */
export async function backupSession(
  operator: string,
  authorization: string | undefined,
  handle: string | undefined,
  sessions: Pick<SessionOperations, "resolve">,
): Promise<string | undefined> {
  if (!operator || authorization !== undefined || !handle) return undefined;
  if ((await sessions.resolve(handle))?.profile.subject !== operator)
    return undefined;
  return createHash("sha256").update(handle).digest("hex");
}

/** Password grants used for confirmation are immediately revoked and never reach the helper. */
export async function confirmOperator(
  operator: string,
  credentials: SessionCredentials,
  authentication: PasswordAuthentication,
): Promise<boolean> {
  try {
    const grant = await authentication.authenticate(credentials);
    await authentication.revoke(grant.refreshToken);
    return grant.profile.subject === operator;
  } catch {
    return false;
  }
}
