// The UI's real request builder and production Fastify entry point speak to the stock Go helper.
// Only browser identity and the fetch transport into Fastify.inject are replaced in this test.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

const repo = fileURLToPath(new URL("../../../../../", import.meta.url));
test(
  "Settings reaches the private stock socket and refuses an incomplete release",
  { timeout: 90000 },
  async (t) => {
    const { backupRequest, readBackupStatus, generateRecoveryKey } =
      await import(
        join(repo, "services/ui/src/backup/adapter/backup-requests.ts")
      );
    const { createHttpApplication } = await import(
      join(
        repo,
        "services/everything/build/application/factory/http-application.js",
      )
    );
    const dir = await mkdtemp(join(tmpdir(), "evb-bridge-"));
    let child, app;
    try {
      const built = spawnSync(
        "go",
        [
          "build",
          "-p",
          "1",
          "-o",
          join(dir, "helper"),
          "./src/application/bootstrap",
        ],
        {
          cwd: join(repo, "services/backup"),
          encoding: "utf8",
          timeout: 60000,
        },
      );
      assert.equal(built.status, 0, built.stderr);
      const socket = join(dir, "api", "helper.sock");
      child = spawn(join(dir, "helper"), [], {
        stdio: "ignore",
        env: {
          BACKUP_SOCKET: socket,
          BACKUP_STAGING: join(dir, "jobs"),
          BACKUP_JOURNAL: join(dir, "journal"),
          BACKUP_OWNERS: join(dir, "owners"),
        },
      });
      await mkdir(join(dir, "owners"));
      for (let i = 0; i < 80; i++) {
        try {
          if ((await stat(socket)).isSocket()) break;
        } catch {}
        await delay(25);
      }
      assert.ok((await stat(socket)).isSocket());
      const owner = "fixture-human",
        origin = "https://fixture.invalid";
      let revoked = 0,
        definition;
      const sessions = {
        resolve: async (handle) =>
          handle === "browser"
            ? {
                profile: { subject: owner, displayName: "Test" },
                accessToken: "test",
              }
            : undefined,
      };
      const authentication = {
        authenticate: async (data) => {
          assert.equal(data.password, "synthetic");
          return {
            profile: { subject: owner },
            refreshToken: "synthetic-grant",
          };
        },
        revoke: async () => {
          revoked++;
        },
      };
      app = await createHttpApplication({
        backup: { socket, operator: owner, authentication },
        publicOrigin: origin,
        sessions,
        apiDocumentation: {
          publish: (doc) => {
            definition = doc;
          },
        },
        chatGptRedirectUri: origin + "/callback",
        readiness: async () => true,
      });
      const headers = { origin, cookie: "__Host-everything-session=browser" };
      t.mock.method(globalThis, "fetch", async (url, init) => {
        assert.equal(init.credentials, "same-origin");
        assert.equal(init.cache, "no-store");
        const r = await app.inject({
          method: init.method,
          url,
          headers: { ...headers, ...init.headers },
          payload: init.body,
        });
        return new Response(r.body, { status: r.statusCode });
      });
      assert.equal(await readBackupStatus(), "unavailable");
      assert.ok(
        !Object.keys(definition.paths).some((path) =>
          path.includes("/settings/backup"),
        ),
      );
      const res = await backupRequest("export", {
        username: "owner",
        password: "synthetic",
        recoveryKey: generateRecoveryKey(),
      });
      assert.equal(res.status, 503);
      assert.equal(revoked, 1);
      headers.authorization = "Bearer synthetic-app";
      assert.equal(await readBackupStatus(), "restricted");
      delete headers.authorization;
      headers.origin = "https://other.invalid";
      assert.equal(await readBackupStatus(), "restricted");
    } finally {
      await app?.close();
      if (child && child.exitCode === null && child.signalCode === null) {
        const done = once(child, "exit");
        child.kill();
        await done;
      }
      await rm(dir, { recursive: true, force: true });
    }
  },
);
