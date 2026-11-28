// Browser transport into the real private Settings Fastify routes. The password grant and session
// resolver are local synthetic identities. No TCP listener, provider or real cookie is needed.
import { backupRequest } from "../../../../../services/ui/src/backup/adapter/backup-requests.ts";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createHttpApplication } from "../../../../../services/everything/build/application/factory/http-application.js";

export async function settingsRequests(socket, hostname, subject) {
  const origin = "https://" + hostname;
  const auth = { username: "fixture", password: "synthetic" };
  const app = await createHttpApplication({
    publicOrigin: origin,
    chatGptRedirectUri: origin + "/callback",
    sessions: {
      resolve: async (handle) =>
        handle === "local-browser"
          ? {
              profile: { subject, displayName: "Fixture" },
              accessToken: "fixture",
            }
          : undefined,
    },
    backup: {
      socket,
      operator: subject,
      authentication: {
        authenticate: async (input) => {
          assert.deepEqual(input, auth);
          return { profile: { subject }, refreshToken: "temporary" };
        },
        revoke: async () => {},
      },
    },
    apiDocumentation: { publish() {} },
    readiness: async () => true,
  });
  const realFetch = globalThis.fetch;
  const headers = { origin, cookie: "__Host-everything-session=local-browser" };
  globalThis.fetch = async (url, init) => {
    assert.ok(url.startsWith("/v1/settings/backup/"));
    assert.equal(init.credentials, "same-origin");
    const r = await app.inject({
      method: init.method,
      url,
      headers: { ...headers, ...init.headers },
      payload:
        init.body instanceof Blob
          ? Buffer.from(await init.body.arrayBuffer())
          : init.body,
    });
    return new Response(r.statusCode === 204 ? null : r.rawPayload, {
      status: r.statusCode,
      headers: {
        "content-type": r.headers["content-type"] ?? "application/octet-stream",
      },
    });
  };
  async function post(verb, body, want = 204, offset) {
    const r = await backupRequest(verb, body, undefined, offset);
    assert.equal(r.status, want, verb + " failed");
    return r;
  }
  async function wait(phase) {
    for (let i = 0; i < 400; i++) {
      const r = await post("status", undefined, 200);
      const status = await r.json();
      if (status.phase === phase) return status;
      assert.ok(
        !["failed", "recovery-required"].includes(status.phase),
        "unexpected " + status.phase + " " + status.reason,
      );
      await delay(35);
    }
    throw new Error("Timed out waiting for " + phase);
  }
  return {
    async export(key) {
      await post("export", { ...auth, recoveryKey: key });
      await wait("download");
      const file = await app.inject({
        method: "POST",
        url: "/v1/settings/backup/download",
        headers: {
          ...headers,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: "",
      });
      assert.equal(file.statusCode, 200);
      assert.match(file.headers["content-disposition"], /everything\.evb/);
      await post("cancel");
      return file.rawPayload;
    },
    async preview(file, key) {
      await post("import", { ...auth, recoveryKey: key, size: file.length });
      for (let offset = 0; offset < file.length; offset += 512 * 1024)
        await post(
          "part",
          new Blob([file.subarray(offset, offset + 512 * 1024)]),
          204,
          offset,
        );
      await post("prepare");
      return (await wait("review")).confirmation;
    },
    async replace(token) {
      await post("replace", {
        ...auth,
        confirmation: token,
        phrase: "REPLACE",
      });
    },
    wait,
    cancel: () => post("cancel"),
    close: () => {
      globalThis.fetch = realFetch;
      return app.close();
    },
  };
}
