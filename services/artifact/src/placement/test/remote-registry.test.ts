import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { test } from "node:test";
import { extract } from "tar-stream";
import {
  RemoteRegistry,
  RemoteRegistryReader,
} from "../adapter/remote-registry.js";
import { remoteStaticServer } from "../factory/remote-static-server.js";
import { imageRepository } from "../../cluster/model/cluster-names.js";
import { buildJobManifest } from "../../image/adapter/build-job-manifest.js";
import { loopbackTls, registryFixture, sha } from "./registry-fixture.js";

test("remote registry holds executable build context and serves immutable static revisions over verified loopback TLS", async (t) => {
  const fixture = await registryFixture(t);
  const id = randomUUID();
  const body = "<h1>remote fixture</h1>";
  const file = {
    path: "guide/index.html",
    sha256: sha(body),
    size: Buffer.byteLength(body),
    executable: true,
  };
  let sourceReads = 0;
  const registry = new RemoteRegistry(
    fixture.access,
    {
      open: async () => {
        sourceReads++;
        return Readable.from([body]);
      },
    },
    "amd64",
  );
  await registry.verifyInstallation(new Set([fixture.podUid]), true);
  await new RemoteRegistryReader(fixture.reader).verifyInstallation(
    new Set([fixture.podUid]),
    false,
  );
  const hash = await registry.publish(id, 1, [file]);
  const remote = remoteStaticServer(new RemoteRegistryReader(fixture.access));
  t.after(() => remote.close());
  const headers = {
    "x-site-id": id,
    "x-site-slug": "manual",
    "x-site-index": hash,
  };
  assert.equal((await remote.inject({ url: "/guide/", headers })).body, body);
  assert.equal(
    (await remote.inject({ url: "/guide?x=1", headers })).headers.location,
    "/manual/guide/?x=1",
  );
  assert.equal(
    (
      await remote.inject({
        url: "/guide/",
        headers: { ...headers, "if-none-match": '"' + file.sha256 + '"' },
      })
    ).statusCode,
    304,
  );
  assert.equal(
    (await remote.inject({ url: "/missing", headers })).statusCode,
    404,
  );
  assert.equal(sourceReads, 1, "serving has no path back to home content");
  const reference = await registry.sourceImage(id, 1, [file]);
  assert.ok(
    reference.startsWith(
      new URL(fixture.access.origin).host +
        "/" +
        imageRepository(id) +
        "/source@sha256:",
    ),
  );
  const source = "/v2/" + imageRepository(id) + "/source";
  const manifest = JSON.parse(
    fixture.manifests.get(source + "/manifests/build-1")!.toString(),
  );
  const tar = fixture.blobs.get(
    source + "/blobs/" + manifest.layers[0].digest,
  )!;
  const unpack = extract();
  let archived = "";
  unpack.on("entry", (entry, stream, next) => {
    assert.equal(entry.name, file.path);
    assert.equal(entry.mode, 0o755);
    stream.on("data", (data) => {
      archived += data;
    });
    stream.on("end", next);
  });
  const finished = new Promise<void>((resolve, reject) => {
    unpack.on("finish", resolve);
    unpack.on("error", reject);
  });
  unpack.end(tar);
  await finished;
  assert.equal(archived, body);
  const job = buildJobManifest(
    {
      buildId: randomUUID(),
      artifactId: id,
      sourceUrl: "",
      sourceImage: reference,
      image: "remote/app:build-1",
      dockerfile: "Dockerfile",
      buildArgs: {},
    },
    {
      namespace: "remote-builds",
      image: "fixture-builder",
      pushSecret: "registry-push",
    },
  );
  const pod = job.spec!.template.spec!;
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(
    pod.volumes?.find((v) => v.name === "context")?.image?.reference,
    reference,
  );
  assert.doesNotMatch(
    JSON.stringify(job),
    /SOURCE_URL|registry\.insecure|svc\.cluster\.local/,
  );
  assert.deepEqual(pod.imagePullSecrets, [{ name: "registry-push" }]);
  const wrong = new RemoteRegistryReader({
    ...fixture.access,
    ca: (await loopbackTls(t)).cert,
  });
  await assert.rejects(wrong.verify(), /TLS certificate/);
  await assert.rejects(
    new RemoteRegistryReader({ ...fixture.access, password: "wrong" }).verify(),
    /registry account/,
  );
});
