import assert from "node:assert/strict";
import test from "node:test";
import { backupSession, confirmOperator } from "../service/backup-authority.js";
import type { PasswordAuthentication } from "@everything/security/password-grant";

test("backup requires the designated human and binds each browser session separately", async () => {
  const sessions = {
    resolve: async () => ({
      profile: { subject: "fixture-owner", displayName: "Fixture" },
      accessToken: "fixture",
    }),
  };
  assert.equal(
    await backupSession("fixture-owner", "Bearer fixture", "example", sessions),
    undefined,
  );
  assert.equal(
    await backupSession("other-human", undefined, "example", sessions),
    undefined,
  );
  assert.equal(
    await backupSession("", undefined, "example", sessions),
    undefined,
  );
  assert.equal(
    await backupSession("fixture-owner", undefined, undefined, sessions),
    undefined,
  );
  const first = await backupSession(
    "fixture-owner",
    undefined,
    "first",
    sessions,
  );
  const second = await backupSession(
    "fixture-owner",
    undefined,
    "second",
    sessions,
  );
  assert.match(first!, /^[a-f0-9]{64}$/);
  assert.notEqual(first, second);
});

test("reauthentication verifies the destination subject and discards the temporary grant", async () => {
  let revoked = 0;
  const provider: PasswordAuthentication = {
    authenticate: async () => ({
      profile: { subject: "owner", displayName: "fixture" },
      accessToken: "fixture",
      refreshToken: "fixture",
      accessExpiresAt: 1000,
      refreshExpiresAt: 2000,
    }),
    refresh: async () => {
      throw new Error();
    },
    revoke: async () => {
      revoked++;
    },
  };
  const input = { username: "fixture", password: "synthetic" };
  assert.equal(await confirmOperator("other", input, provider), false);
  assert.equal(await confirmOperator("owner", input, provider), true);
  assert.equal(revoked, 2);
  assert.equal(
    await confirmOperator("owner", input, {
      ...provider,
      authenticate: async () => {
        throw new Error();
      },
    }),
    false,
  );
});
