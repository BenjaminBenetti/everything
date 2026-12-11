// Browser transport into the real private Settings Fastify routes. The password grant and session
// resolver are local synthetic identities. No TCP listener, provider or real cookie is needed.
import {
  backupRequest,
  readBackupStatus,
} from "../../../../../services/ui/src/backup/adapter/backup-requests.ts";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createHttpApplication } from "../../../../../services/everything/build/application/factory/http-application.js";

/** A string is a recovery key, as before. An object names its credential, such as
 * { backupPassword }, which the helper protects with format 2. */
const credential = (key) =>
  typeof key === "string" ? { recoveryKey: key } : key;

export async function settingsRequests(socket, hostname, subject, native) {
  const origin = "https://" + hostname;
  const auth = native?.credentials ?? {
    username: "fixture",
    password: "synthetic",
  };
  let app,
    address,
    handle = "local-browser";
  if (native) {
    handle = (await native.signIn()).handle;
    address = native.address();
    const other = (await native.memberSignIn()).handle;
    for (const restricted of [
      { origin, cookie: "__Host-everything-session=" + other },
      {
        origin: "https://another.invalid",
        cookie: "__Host-everything-session=" + handle,
      },
      {
        origin,
        authorization: "Bearer fixture",
        cookie: "__Host-everything-session=" + handle,
      },
    ]) {
      assert.equal(
        (
          await fetch(address + "/v1/settings/backup/status", {
            method: "POST",
            headers: restricted,
          })
        ).status,
        403,
      );
    }
    assert.equal((await fetch(address + "/health/ready")).status, 200);
  } else
    app = await createHttpApplication({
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
  const headers = { origin, cookie: "__Host-everything-session=" + handle };
  globalThis.fetch = async (url, init) => {
    if (typeof url !== "string" || !url.startsWith("/v1/settings/backup/"))
      return realFetch(url, init);
    assert.equal(init.credentials, "same-origin");
    if (address)
      return realFetch(address + url, {
        ...init,
        headers: { ...headers, ...init.headers },
      });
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
      let status;
      try {
        status = await readBackupStatus();
      } catch (error) {
        if (!(error instanceof TypeError) || !native) throw error;
        await delay(35);
        continue;
      }
      // Fastify may answer 503 while closing. Match the UI's bounded test polling across
      // the deliberate controller restart, while requiring the same authorized session.
      if (native && phase === "restored" && status === "unavailable") {
        await delay(35);
        continue;
      }
      assert.equal(typeof status, "object", "Settings status " + status);
      assert.notEqual(
        status.phase,
        "unavailable",
        "unavailable owner " + status.store,
      );
      if (status.phase === phase) return status;
      assert.ok(
        !["failed", "recovery-required"].includes(status.phase),
        "unexpected " +
          status.phase +
          " " +
          status.reason +
          " " +
          (status.store ?? ""),
      );
      await delay(35);
    }
    throw new Error("Timed out waiting for " + phase);
  }
  return {
    status: async () => (await post("status", undefined, 200)).json(),
    async export(key) {
      await post("export", { ...auth, ...credential(key) });
      await wait("download");
      const download = {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/x-www-form-urlencoded",
        },
      };
      if (address) {
        const response = await realFetch(
          address + "/v1/settings/backup/download",
          { ...download, body: "" },
        );
        assert.equal(response.status, 200);
        assert.match(
          response.headers.get("content-disposition"),
          /everything\.evb/,
        );
        const bytes = Buffer.from(await response.arrayBuffer());
        await post("cancel");
        return bytes;
      }
      const file = await app.inject({
        ...download,
        url: "/v1/settings/backup/download",
        payload: "",
      });
      assert.equal(file.statusCode, 200);
      assert.match(file.headers["content-disposition"], /everything\.evb/);
      await post("cancel");
      return file.rawPayload;
    },
    async preview(file, key) {
      await post("import", {
        ...auth,
        ...credential(key),
        size: file.length,
      });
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
      return app?.close();
    },
  };
}
