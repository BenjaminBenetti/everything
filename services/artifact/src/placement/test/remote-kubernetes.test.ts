import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { parseRemoteProfile } from "../config/remote-profile.js";
import { remoteTarget } from "../factory/remote-target.js";
import { FileContentStore } from "../../content/service/file-content-store.js";
import type { V1Deployment, V1Job, V1Service } from "@kubernetes/client-node";
import {
  artifactResourceName,
  buildJobName,
  imageRepository,
} from "../../cluster/model/cluster-names.js";
import { loopbackTls, registryFixture } from "./registry-fixture.js";

test("explicit remote clients submit the remote Job, apply a digest-pinned workload and verify registry location, RBAC and credentials", async (t) => {
  const tls = await loopbackTls(t);
  const registry = await registryFixture(t);
  let registryUid = registry.podUid;
  let allow = false;
  let podAccount = registry.reader;
  const markerUid = randomUUID();
  const token = randomUUID();
  const buildId = randomUUID();
  const appId = randomUUID();
  const workloadName = artifactResourceName(appId);
  const applied: (V1Deployment | V1Service)[] = [];
  const deleted: string[] = [];
  const jobUid = randomUUID();
  const job = buildJobName(buildId);
  const digest = "sha256:" + "c".repeat(64);
  const seen: string[] = [];
  let owner = jobUid;
  let reportedMarker = markerUid;
  let validToken = token;
  let created: V1Job | undefined;
  const server = createServer(tls, async (req, res) => {
    const url = new URL(req.url!, "https://fixture.invalid");
    const path = url.pathname;
    seen.push(path);
    let status = 200;
    let result: unknown;
    if (req.headers.authorization !== "Bearer " + validToken) status = 401;
    else if (
      path === "/api/v1/namespaces/remote-apps/configmaps/app-deployment-target"
    ) {
      result = {
        kind: "ConfigMap",
        apiVersion: "v1",
        metadata: { uid: reportedMarker },
        immutable: true,
        data: {
          registryNamespace: "remote-install",
          registry: registry.access.origin,
          buildNamespace: "remote-builds",
          servingSuffix: "upstream.example.invalid",
          architecture: "amd64",
          imageVolumes: "ready",
        },
      };
    } else if (
      path === "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews"
    ) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const review = JSON.parse(Buffer.concat(chunks).toString());
      result = {
        apiVersion: "authorization.k8s.io/v1",
        kind: "SelfSubjectAccessReview",
        status: {
          allowed:
            allow &&
            review.spec.resourceAttributes.resource !== "clusterrolebindings",
        },
      };
    } else if (path === "/apis/apps/v1" || path === "/api/v1") {
      const apps = path === "/apis/apps/v1";
      result = {
        kind: "APIResourceList",
        apiVersion: "v1",
        groupVersion: apps ? "apps/v1" : "v1",
        resources: [
          {
            name: apps ? "deployments" : "services",
            kind: apps ? "Deployment" : "Service",
            namespaced: true,
            verbs: ["patch"],
          },
        ],
      };
    } else if (
      path.includes("/namespaces/remote-apps/") &&
      path.endsWith("/" + workloadName) &&
      req.method === "PATCH"
    ) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const object = JSON.parse(Buffer.concat(chunks).toString());
      applied.push(object);
      result = object;
    } else if (
      path.includes("/namespaces/remote-apps/") &&
      path.endsWith("/" + workloadName) &&
      req.method === "DELETE"
    ) {
      deleted.push(path);
      result = {
        kind: "Status",
        apiVersion: "v1",
        status: "Success",
        code: 200,
      };
    } else if (path.endsWith("/services/app-registry")) {
      result = {
        metadata: {
          annotations: {
            "everything.dev/registry-origin": registry.access.origin,
          },
        },
        spec: { type: "ClusterIP", selector: { app: "app-registry" } },
      };
    } else if (path.endsWith("/endpoints/app-registry")) {
      result = {
        subsets: [
          {
            addresses: [
              {
                ip: "127.0.0.1",
                targetRef: {
                  kind: "Pod",
                  namespace: "remote-install",
                  uid: registryUid,
                },
              },
            ],
          },
        ],
      };
    } else if (
      path.endsWith("/secrets/registry-pull") ||
      path.endsWith("/secrets/registry-push")
    ) {
      const account = path.endsWith("pull") ? podAccount : registry.access;
      const auth = Buffer.from(
        account.username + ":" + account.password,
      ).toString("base64");
      const docker = { auths: { [new URL(account.origin).host]: { auth } } };
      result = {
        type: "kubernetes.io/dockerconfigjson",
        data: {
          ".dockerconfigjson": Buffer.from(JSON.stringify(docker)).toString(
            "base64",
          ),
        },
      };
    } else if (
      path === "/apis/batch/v1/namespaces/remote-builds/jobs" &&
      req.method === "POST"
    ) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      created = JSON.parse(Buffer.concat(chunks).toString());
      result = created;
      status = 201;
    } else if (path === "/apis/batch/v1/namespaces/remote-builds/jobs/" + job) {
      result = {
        kind: "Job",
        apiVersion: "batch/v1",
        metadata: { uid: jobUid },
        status: { succeeded: 1 },
      };
    } else if (path === "/api/v1/namespaces/remote-builds/pods") {
      result = {
        kind: "PodList",
        apiVersion: "v1",
        items: [
          {
            metadata: {
              ownerReferences: [{ uid: owner, kind: "Job", controller: true }],
            },
            status: {
              containerStatuses: [
                {
                  name: "buildkit",
                  state: { terminated: { exitCode: 0, message: digest } },
                },
              ],
            },
          },
        ],
      };
    } else status = 404;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(
      JSON.stringify(
        result ?? { kind: "Status", code: status, status: "Failure" },
      ),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const raw = {
    markerUid,
    label: "Fixture app cluster",
    server: "https://127.0.0.1:" + (server.address() as AddressInfo).port,
    token,
    ca: tls.cert,
    namespace: "remote-apps",
    registryNamespace: "remote-install",
    buildNamespace: "remote-builds",
    servingSuffix: "upstream.example.invalid",
    architecture: "amd64",
    storageClass: "",
    servingTls: { ca: tls.cert, ...tls },
    registry: registry.access,
  };
  const profile = parseRemoteProfile(JSON.stringify(raw));
  const target = remoteTarget(
    profile,
    new FileContentStore("/unused-fixture-content"),
    "fixture-builder",
  );
  t.after(() => target.close());
  await target.verifyIdentity!();
  await assert.rejects(target.verify(), /Grant patch on deployments/);
  allow = true;
  registryUid = randomUUID();
  await assert.rejects(target.verify(), /does not belong to a ready pod/);
  registryUid = registry.podUid;
  podAccount = { ...registry.reader, password: randomUUID() };
  await assert.rejects(target.verify(), /registry account/);
  podAccount = registry.reader;
  await target.runner.start({
    buildId,
    artifactId: randomUUID(),
    dockerfile: "Dockerfile",
    sourceImage: "fixture/source@" + digest,
    sourceUrl: "",
    image: "fixture/image:build-1",
    buildArgs: {},
  });
  assert.equal(created?.metadata?.namespace, "remote-builds");
  assert.equal(
    created?.spec?.template.spec?.nodeSelector?.["kubernetes.io/arch"],
    "amd64",
  );
  assert.deepEqual(await target.runner.progress(buildId), {
    phase: "succeeded",
    reason: null,
    digest,
  });
  const image =
    new URL(registry.access.origin).host +
    "/" +
    imageRepository(appId) +
    "@" +
    digest;
  await target.workloads.apply({
    artifactId: appId,
    slug: "fixture",
    image,
    release: 1,
    databaseFingerprint: null,
    settings: {
      port: 8080,
      env: {},
      database: false,
      capabilities: [],
      diskGi: null,
      healthPath: "/health",
    },
    capabilities: { secretNames: [], fingerprint: null },
    credentials: [],
  });
  const workload = applied.find(
    (obj) => obj.kind === "Deployment",
  ) as V1Deployment;
  assert.equal(workload.metadata?.namespace, raw.namespace);
  assert.equal(
    workload.spec?.template.spec?.nodeSelector?.["kubernetes.io/arch"],
    "amd64",
  );
  assert.equal(workload.spec?.template.spec?.containers[0]?.image, image);
  assert.equal(
    workload.spec?.template.spec?.automountServiceAccountToken,
    false,
  );
  assert.deepEqual(workload.spec?.template.spec?.imagePullSecrets, [
    { name: "registry-pull" },
  ]);
  assert.equal(
    applied.find((obj) => obj.kind === "Service")?.metadata?.name,
    workloadName,
  );
  await target.workloads.stop(appId);
  assert.ok(
    deleted.includes(
      "/apis/apps/v1/namespaces/remote-apps/deployments/" + workloadName,
    ),
  );
  owner = randomUUID();
  assert.equal((await target.runner.progress(buildId)).phase, "failed");
  reportedMarker = randomUUID();
  await assert.rejects(target.verifyIdentity!(), /does not match/);
  validToken = randomUUID();
  await assert.rejects(target.verifyIdentity!(), /credential/);
  assert.ok(
    seen.every(
      (path) =>
        path === "/apis/apps/v1" ||
        path === "/api/v1" ||
        path.includes("remote-apps") ||
        path.includes("remote-builds") ||
        path.includes("remote-install") ||
        path.endsWith("selfsubjectaccessreviews"),
    ),
  );
  for (const change of [
    { exec: {} },
    { skipTLSVerify: true },
    { server: "http://fixture.invalid" },
    { buildNamespace: raw.namespace },
  ])
    assert.throws(
      () => parseRemoteProfile(JSON.stringify({ ...raw, ...change })),
      /Invalid remote/,
    );
});
