import assert from "node:assert/strict";
import { TLSSocket } from "node:tls";
import { once } from "node:events";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { test } from "node:test";
import {
  createPublicApplication,
  createPublicAppsApplication,
} from "../../application/factory/public-application.js";
import { ArtifactLookup } from "../../artifact/service/artifact-lookup.js";
import {
  MemoryArtifacts,
  owner,
} from "../../artifact/test/artifact-fixture.js";
import { ArtifactProxy } from "../../viewing/adapter/artifact-proxy.js";
import { ViewCookie } from "../../viewing/handler/view-cookie.js";
import { ViewPassCredentials } from "../../viewing/handler/view-pass-credentials.js";
import { AppResponseGuard } from "../../viewing/service/app-response-guard.js";
import { ViewAccess } from "../../viewing/service/view-access.js";
import { ViewPasses } from "../../viewing/service/view-passes.js";
import { memoryCredentials } from "../../viewing/test/view-fixture.js";
import { remoteStaticServer } from "../factory/remote-static-server.js";
import { loopbackTls, sha } from "./registry-fixture.js";

test("both admittance hosts serve remote static and dynamic apps through mutual TLS under the saved visibility", async (t) => {
  const artifacts = new MemoryArtifacts();
  const page = "remote static";
  const files = JSON.stringify([
    {
      path: "index.html",
      sha256: sha(page),
      size: page.length,
      executable: false,
    },
  ]);
  const staticSite = remoteStaticServer({
    open: async (_id, hash) =>
      Readable.from([Buffer.from(hash === sha(files) ? files : page)]),
  });
  t.after(() => staticSite.close());
  for (const kind of ["static", "dynamic"] as const)
    for (const visibility of ["private", "public"] as const)
      artifacts.add(kind, visibility + "-" + kind, {
        visibility,
        targetId: "remote",
        siteIndex: sha(files),
        running: true,
        release: 1,
        ...(kind === "static" ? { liveRevision: 1 } : { liveDeployment: 1 }),
      });
  const serverKeys = await loopbackTls(t);
  const client = await loopbackTls(t);
  const received: { path: string; cookie?: string; authorized: boolean }[] = [];
  const gateway = createServer(
    {
      ...serverKeys,
      ca: client.cert,
      requestCert: true,
      rejectUnauthorized: true,
    },
    async (req, res) => {
      received.push({
        path: req.url!,
        ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}),
        authorized: req.socket instanceof TLSSocket && req.socket.authorized,
      });
      if (req.headers["x-site-id"]) {
        const result = await staticSite.inject({
          url: req.url!,
          method: "GET",
          headers: req.headers,
        });
        res.writeHead(result.statusCode, result.headers);
        res.end(result.rawPayload);
      } else res.end("remote dynamic");
    },
  );
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => {
    gateway.closeAllConnections();
    return new Promise<void>((resolve) => gateway.close(() => resolve()));
  });
  const upstream =
    "https://127.0.0.1:" + (gateway.address() as AddressInfo).port;
  const artifactOrigin = "https://private.invalid";
  const publicAppsOrigin = "https://published.invalid";
  const cookie = new ViewCookie(artifactOrigin);
  const passCredentials = new ViewPassCredentials();
  const { grants, sessions, passes: passRecords } = memoryCredentials();
  const access = new ViewAccess(artifacts, grants, sessions, artifactOrigin);
  const passes = new ViewPasses(new ArtifactLookup(artifacts), passRecords);
  const tls = { ca: serverKeys.cert, ...client };
  const serving = {
    artifacts,
    publicOrigin: "https://everything.invalid",
    site: { resolve: async () => assert.fail("home resolved a remote file") },
    content: { open: async () => assert.fail("home served a remote payload") },
    staticOrigin: () => upstream,
    proxy: new ArtifactProxy(
      "home",
      [...cookie.privateCookies, passCredentials.cookieName],
      { read: async () => [] },
      new AppResponseGuard(),
      (app) => {
        assert.equal(app.targetId, "remote");
        return upstream;
      },
    ),
  };
  const host = await createPublicApplication(
    {
      ...serving,
      artifactOrigin,
      publicAppsOrigin,
      cookie,
      passes,
      passCredentials,
      access,
      apiKeys: { authenticate: async () => undefined },
    },
    ["private.invalid"],
    tls,
  );
  const publicHost = await createPublicAppsApplication(
    serving,
    ["published.invalid"],
    tls,
  );
  t.after(() => Promise.all([host.close(), publicHost.close()]).then(() => {}));
  for (const kind of ["static", "dynamic"]) {
    const slug = "private-" + kind;
    const url = "/" + slug + "/";
    const before = received.length;
    assert.equal(
      (await publicHost.inject({ url, headers: { host: "published.invalid" } }))
        .statusCode,
      404,
    );
    assert.notEqual(
      (await host.inject({ url, headers: { host: "private.invalid" } }))
        .statusCode,
      200,
    );
    assert.equal(received.length, before);
    const grant = await access.grant(owner, { slug });
    const session = await access.redeem(
      new URL(grant.url).searchParams.get("code")!,
    );
    const signedIn = await host.inject({
      url,
      headers: {
        host: "private.invalid",
        origin: artifactOrigin,
        cookie: cookie.name + "=" + session!.sessionToken,
      },
    });
    assert.equal(signedIn.body, "remote " + kind);
    const anonymous = await publicHost.inject({
      url: "/public-" + kind + "/",
      headers: { host: "published.invalid" },
    });
    assert.equal(anonymous.body, "remote " + kind);
  }
  assert.equal(received.length, 4);
  assert.ok(received.every((req) => req.authorized && !req.cookie));
});
