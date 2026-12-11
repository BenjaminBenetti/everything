import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Fastify from "fastify";
import fastifyCookie from "@fastify/cookie";
import { errorHandler } from "@everything/errors/fastify";
import type { SessionCredentials } from "@everything/security/browser";
import type { PasswordAuthentication } from "@everything/security/password-grant";
import { strictRequestValidation } from "../../http/config/request-validation.js";
import { SessionCookie } from "../../session/handler/session-cookie.js";
import { backupController } from "../controller/backup-controller.js";

// Public synthetic test vectors: the operator's sign-in and two backup passwords.
const origin = "http://everything.invalid";
const operator = { username: "operator", password: "operator sign-in" };
const decomposed = "  Hütte am See — 雨の日 🌧 nine  ".normalize("NFD");
const keyShaped = "Pw7_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaA";

interface Relayed {
  path: string;
  session: string | undefined;
  body: string;
}

/** The real controller, validation and error mapping, with a stand-in helper on a Unix socket. */
async function gateway(t: test.TestContext, helperStatus = 204) {
  const dir = await mkdtemp(join(tmpdir(), "backup-gateway-"));
  const socket = join(dir, "helper.sock");
  const relayed: Relayed[] = [];
  const helper: Server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (part: Buffer) => parts.push(part));
    req.on("end", () => {
      relayed.push({
        path: req.url ?? "",
        session: req.headers["x-backup-session"] as string | undefined,
        body: Buffer.concat(parts).toString("utf8"),
      });
      res.writeHead(helperStatus).end();
    });
  });
  await new Promise<void>((resolve) => helper.listen(socket, resolve));
  const signIns: SessionCredentials[] = [];
  const authentication: PasswordAuthentication = {
    authenticate: async (credentials) => {
      signIns.push(credentials);
      if (credentials.password !== operator.password) throw new Error();
      return {
        profile: { subject: "owner", displayName: "Fixture" },
        accessToken: "fixture",
        refreshToken: "fixture",
        accessExpiresAt: 1,
        refreshExpiresAt: 2,
      };
    },
    refresh: async () => {
      throw new Error();
    },
    revoke: async () => {},
  };
  const app = Fastify({ ajv: strictRequestValidation });
  app.setErrorHandler(errorHandler);
  await app.register(fastifyCookie);
  await app.register(
    (scope) =>
      backupController(
        scope,
        { operator: "owner", socket, authentication },
        {
          resolve: async (handle) =>
            handle === "browser"
              ? {
                  accessToken: "fixture",
                  profile: { subject: "owner", displayName: "Fixture" },
                }
              : undefined,
          signIn: async () => {
            throw new Error();
          },
          signOut: async () => {},
        },
        new SessionCookie(origin),
      ),
    { prefix: "/v1/settings/backup" },
  );
  t.after(async () => {
    await app.close();
    await new Promise((resolve) => helper.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const post = (command: string, payload: object) =>
    app.inject({
      method: "POST",
      url: "/v1/settings/backup/" + command,
      headers: {
        origin,
        "sec-fetch-site": "same-origin",
        cookie: "everything-session=browser",
        "content-type": "application/json",
      },
      payload: JSON.stringify(payload),
    });
  return { post, relayed, signIns };
}

test("a backup password reaches only the helper, in NFC form, without the operator's sign-in", async (t) => {
  const { post, relayed, signIns } = await gateway(t);
  const res = await post("export", { ...operator, backupPassword: decomposed });
  assert.equal(res.statusCode, 204);
  assert.deepEqual(signIns, [operator]);
  assert.equal(relayed.length, 1);
  assert.equal(relayed[0]!.path, "/export");
  assert.match(relayed[0]!.session!, /^[a-f0-9]{64}$/);
  assert.deepEqual(JSON.parse(relayed[0]!.body), {
    backupPassword: decomposed.normalize("NFC"),
  });
  assert.ok(!relayed[0]!.body.includes(operator.password));

  assert.equal(
    (
      await post("import", {
        ...operator,
        backupPassword: keyShaped,
        size: 906,
      })
    ).statusCode,
    204,
  );
  assert.deepEqual(JSON.parse(relayed[1]!.body), {
    backupPassword: keyShaped,
    size: 906,
  });
});

test("a recovery key is relayed exactly as before", async (t) => {
  const { post, relayed } = await gateway(t);
  const res = await post("import", {
    ...operator,
    recoveryKey: keyShaped,
    size: 817,
  });
  assert.equal(res.statusCode, 204);
  assert.deepEqual(JSON.parse(relayed[0]!.body), {
    recoveryKey: keyShaped,
    size: 817,
  });
});

test("the largest password fits the helper's request bound", async (t) => {
  const { post, relayed } = await gateway(t);
  for (const backupPassword of [
    "🌧".repeat(256),
    '"\\'.repeat(128),
    // 128 characters that NFC expands to 256.
    "\u0958".repeat(128),
  ]) {
    const res = await post("export", { ...operator, backupPassword });
    assert.equal(res.statusCode, 204);
  }
  for (const { body } of relayed)
    assert.ok(Buffer.byteLength(body) <= 4096, "helper accepts 4096 bytes");
});

test("invalid backup passwords and ambiguous credentials fail before reauthentication", async (t) => {
  const { post, relayed, signIns } = await gateway(t);
  for (const [body, code] of [
    [{ backupPassword: "eleven char" }, "BACKUP_PASSWORD_INVALID"],
    // Twelve code points that compose to eleven.
    [{ backupPassword: "e\u0301leven char" }, "BACKUP_PASSWORD_INVALID"],
    [{ backupPassword: "a".repeat(257) }, "BACKUP_PASSWORD_INVALID"],
    [{ backupPassword: "\u0958".repeat(129) }, "BACKUP_PASSWORD_INVALID"],
    [{ backupPassword: "twelve chars\nplus" }, "BACKUP_PASSWORD_INVALID"],
    [{ backupPassword: "twelve chars \ud800" }, "BACKUP_PASSWORD_INVALID"],
    [{ backupPassword: "" }, "INVALID_REQUEST"],
    [{ backupPassword: decomposed, recoveryKey: keyShaped }, "INVALID_REQUEST"],
    // Presence names a credential, so an empty or null second field is still ambiguous.
    [{ backupPassword: decomposed, recoveryKey: "" }, "INVALID_REQUEST"],
    [{ recoveryKey: keyShaped, backupPassword: null }, "INVALID_REQUEST"],
    // Only canonical keys decode: a final character with padding bits set is refused here.
    [{ recoveryKey: keyShaped.slice(0, 42) + "B" }, "INVALID_REQUEST"],
    [{}, "INVALID_REQUEST"],
  ] as const) {
    const res = await post("export", { ...operator, ...body });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().code, code);
  }
  assert.equal(relayed.length, 0);
  assert.equal(signIns.length, 0);
});

test("an export can't reuse the operator's sign-in password", async (t) => {
  const { post, relayed, signIns } = await gateway(t);
  const res = await post("export", {
    ...operator,
    backupPassword: operator.password,
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, "BACKUP_PASSWORD_REUSED");
  assert.equal(relayed.length + signIns.length, 0);
});

test("a wrong operator password is refused without reaching the helper", async (t) => {
  const { post, relayed } = await gateway(t);
  const res = await post("export", {
    ...operator,
    password: "not the operator",
    backupPassword: decomposed,
  });
  assert.equal(res.statusCode, 403);
  assert.equal(res.json().code, "BACKUP_OPERATOR_REQUIRED");
  assert.equal(relayed.length, 0);
});

test("a helper that refuses the request fails closed with a reload hint", async (t) => {
  const { post } = await gateway(t, 400);
  const res = await post("export", { ...operator, backupPassword: decomposed });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().code, "BACKUP_REQUEST_REJECTED");
});
