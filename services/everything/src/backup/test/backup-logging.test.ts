import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Public synthetic vectors. None of them may appear in any log line.
const secrets = {
  operatorPassword: "operator sign-in for the log check",
  backupPassword: "  Log check — backup password 🌧  ",
  recoveryKey: "Lg7_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbA",
};

/** Runs the production HTTP application, with its own logger settings, in a child process whose
 * standard output and error are the only place its logs can go. A stand-in helper accepts exports
 * and rejects imports, so success, refusal and error paths all log. */
const child = `
import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { createHttpApplication } = await import(process.env.APP);
const secrets = JSON.parse(process.env.SECRETS);
const dir = await mkdtemp(join(tmpdir(), "backup-log-"));
const socket = join(dir, "helper.sock");
const helper = createServer((req, res) => {
  req.resume();
  req.on("end", () => res.writeHead(req.url === "/import" ? 400 : 204).end());
});
await new Promise((resolve) => helper.listen(socket, resolve));
const origin = "https://everything.invalid";
const app = await createHttpApplication({
  publicOrigin: origin,
  chatGptRedirectUri: origin + "/callback",
  sessions: {
    resolve: async (handle) =>
      handle === "browser"
        ? { profile: { subject: "owner", displayName: "Fixture" }, accessToken: "fixture" }
        : undefined,
  },
  backup: {
    socket,
    operator: "owner",
    authentication: {
      authenticate: async (input) => {
        if (input.password !== secrets.operatorPassword) throw new Error("refused");
        return { profile: { subject: "owner" }, refreshToken: "temporary" };
      },
      revoke: async () => {},
    },
  },
  apiDocumentation: { publish() {} },
  readiness: async () => true,
});
const headers = { origin, cookie: "__Host-everything-session=browser" };
const operator = { username: "operator", password: secrets.operatorPassword };
const results = [];
for (const [verb, body] of [
  ["export", { ...operator, backupPassword: secrets.backupPassword }],
  ["import", { ...operator, recoveryKey: secrets.recoveryKey, size: 1 }],
  ["import", { ...operator, backupPassword: secrets.backupPassword, size: 1 }],
  ["export", { ...operator, password: "wrong", backupPassword: secrets.backupPassword }],
  ["export", { ...operator, backupPassword: secrets.backupPassword, recoveryKey: secrets.recoveryKey }],
  ["export", { ...operator, backupPassword: "short" + secrets.recoveryKey.slice(0, 2) }],
  ["export", { ...operator, backupPassword: secrets.operatorPassword }],
]) {
  const res = await app.inject({ method: "POST", url: "/v1/settings/backup/" + verb, headers, payload: body });
  results.push(res.statusCode);
}
await app.close();
helper.close();
process.stderr.write("RESULTS " + JSON.stringify(results) + "\\n");
`;

test("backup secrets never reach the gateway's logs", async () => {
  const app = fileURLToPath(
    new URL("../../application/factory/http-application.ts", import.meta.url),
  );
  const output = await new Promise<string>((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", child],
      {
        env: { ...process.env, APP: app, SECRETS: JSON.stringify(secrets) },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const chunks: Buffer[] = [];
    proc.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    proc.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
    proc.on("error", reject);
    proc.on("close", (code) =>
      code === 0
        ? resolve(Buffer.concat(chunks).toString("utf8"))
        : reject(new Error(Buffer.concat(chunks).toString("utf8"))),
    );
  });
  // Every path ran and was logged: accepted, helper-rejected, wrong sign-in, invalid input.
  assert.match(output, /RESULTS \[204,400,400,403,400,400,400\]/);
  const lines = output.split("\n").filter((line) => line.startsWith("{"));
  assert.ok(
    lines.filter((line) => line.includes("/v1/settings/backup/")).length >= 7,
    "expected request logs",
  );
  const normalized = output.normalize("NFC");
  for (const [name, secret] of Object.entries(secrets)) {
    for (const form of [
      secret,
      secret.trim(),
      JSON.stringify(secret).slice(1, -1),
    ])
      assert.ok(!normalized.includes(form), name + " appeared in the logs");
  }
  assert.doesNotMatch(output, /backupPassword|recoveryKey/);
});
