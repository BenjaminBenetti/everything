import assert from "node:assert/strict";
import { test } from "node:test";
import type { PasswordAuthentication } from "@everything/security/password-grant";
import { scopedAppClientProtocol } from "@everything/artifact-contracts/everything-api";
import { savedStateApplication } from "../factory/saved-state-application.js";
import type { SessionOperations } from "../../session/interface/session-operations.js";

/** A saved-state listener whose ordinary process is stopped, as during a restore's hold. */
async function heldListener() {
  const refused = async () => {
    throw new Error("No credential is checked here");
  };
  const sessions: SessionOperations = {
    signIn: refused,
    resolve: async () => undefined,
    signOut: async () => {},
  };
  return savedStateApplication(
    {
      operator: "synthetic-operator",
      socket: "/nonexistent/helper.sock",
      authentication: {
        authenticate: refused,
      } as unknown as PasswordAuthentication,
    },
    sessions,
    "https://everything.test",
    async () => {
      throw new Error("Everything is starting.");
    },
  );
}

test("while the ordinary process is held, the saved-state listener answers the scoped client protocol constant, and nothing else of the internal API", async () => {
  const app = await heldListener();
  try {
    // The ordinary process isn't ready, which is when a restore resumes apps.
    assert.equal(
      (await app.inject({ method: "GET", url: "/health/ready" })).statusCode,
      503,
    );
    const answer = await app.inject({
      method: "GET",
      url: "/internal/app-clients",
    });
    assert.equal(answer.statusCode, 200);
    assert.deepEqual(answer.json(), {
      scopedAppClients: scopedAppClientProtocol,
    });
    assert.equal(answer.headers["cache-control"], "no-store");
    // No other method, path, or internal route is served, so nothing can write or read data here.
    for (const [method, url] of [
      ["POST", "/internal/app-clients"],
      ["PUT", "/internal/app-clients"],
      ["DELETE", "/internal/app-clients"],
      ["GET", "/internal/app-clients/resolution"],
      ["POST", "/internal/app-clients/resolution"],
      ["GET", "/internal"],
      ["GET", "/internal/v1/owners/owner/artifacts"],
      ["GET", "/v1/models"],
    ] as const)
      assert.equal(
        (await app.inject({ method, url })).statusCode,
        404,
        `${method} ${url}`,
      );
    // Settings stays behind its operator session.
    const status = await app.inject({
      method: "POST",
      url: "/v1/settings/backup/status",
      headers: { origin: "https://everything.test" },
    });
    assert.deepEqual(
      [status.statusCode, status.json().code],
      [403, "BACKUP_OPERATOR_REQUIRED"],
    );
  } finally {
    await app.close();
  }
});
