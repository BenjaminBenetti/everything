import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import Fastify from "fastify";
import { strictRequestValidation } from "../../http/config/request-validation.js";
import { CoreV1Api, KubeConfig, type V1Secret } from "@kubernetes/client-node";
import { SessionCipher } from "@everything/security/session-cipher";
import { writeRecord } from "@everything/persistence/backup-records";
import {
  AppCredentialOwner,
  portableAppCipher,
} from "../adapter/app-credential-owner.js";
import { NamedKubernetesSecrets } from "../adapter/named-kubernetes-secrets.js";
import { PeerNamedSecrets } from "../adapter/peer-named-secrets.js";
import { namedSecretController } from "../controller/named-secret-controller.js";
import { location, type SecretBinding } from "../model/secret-address.js";
import {
  newAppApiKey,
  appApiKeyHash,
} from "../../capability/model/app-api-key.js";
import { HashedAppApiKeyStore } from "../../capability/service/hashed-app-api-key-store.js";
import { MemoryAppApiKeyRecords } from "../../capability/test/api-key-fixture.js";
import { KubernetesCapabilitySecrets } from "../../capability/adapter/kubernetes-capability-secrets.js";
import { KubernetesCredentialSecrets } from "../../credential/adapter/kubernetes-credential-secrets.js";
import { projectionSecrets } from "../adapter/secret-inventory.js";
import type { KubernetesClients } from "../../cluster/factory/kubernetes-client.js";

/** Protocol fixture implements only named Secret requests with immutable values and UID/RV checks.
 * An unscoped list, a different namespace or an unexpected API path has no matching handler. */
async function site(namespace: string) {
  const objects = new Map<string, V1Secret>();
  let sequence = 0;
  let failCreate = false;
  const tmp = await mkdtemp(join(tmpdir(), "evb-test-tls-"));
  const certPath = join(tmp, "cert.pem"),
    keyPath = join(tmp, "key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-days",
      "1",
      "-config",
      "/dev/null",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { stdio: "ignore" },
  );
  const cert = await readFile(certPath),
    key = await readFile(keyPath);
  await rm(tmp, { recursive: true, force: true });
  const kube = Fastify({ logger: false, https: { cert, key } });
  const prefix = "/api/v1/namespaces/" + namespace + "/secrets";
  kube.get<{ Params: { name: string } }>(
    prefix + "/:name",
    async (req, res) =>
      objects.get(req.params.name) ??
      res.code(404).send({ kind: "Status", code: 404 }),
  );
  kube.post<{ Body: V1Secret }>(prefix, async (req, res) => {
    if (failCreate) {
      failCreate = false;
      return res.code(503).send({ code: 503 });
    }
    const body = req.body,
      name = body.metadata!.name!;
    if (objects.has(name)) return res.code(409).send({ code: 409 });
    Object.assign(body.metadata!, {
      uid: randomUUID(),
      resourceVersion: String(++sequence),
    });
    objects.set(name, body);
    return res.code(201).send(body);
  });
  kube.put<{ Params: { name: string }; Body: V1Secret }>(
    prefix + "/:name",
    async (req, res) => {
      const b = req.body,
        old = objects.get(req.params.name);
      if (
        !old ||
        old.immutable ||
        old.metadata!.resourceVersion !== b.metadata?.resourceVersion ||
        old.metadata!.uid !== b.metadata?.uid
      )
        return res.code(409).send({ code: 409 });
      b.metadata!.resourceVersion = String(++sequence);
      objects.set(req.params.name, b);
      return b;
    },
  );
  kube.delete<{
    Params: { name: string };
    Body: { preconditions: { uid: string; resourceVersion: string } };
  }>(prefix + "/:name", async (req, res) => {
    const old = objects.get(req.params.name),
      pre = req.body?.preconditions;
    if (
      !old ||
      old.metadata?.uid !== pre?.uid ||
      old.metadata?.resourceVersion !== pre?.resourceVersion
    )
      return res.code(409).send({ code: 409 });
    objects.delete(req.params.name);
    return { apiVersion: "v1", kind: "Status", status: "Success", code: 200 };
  });
  const url = await kube.listen({ host: "127.0.0.1", port: 0 });
  const synthetic = new KubeConfig();
  synthetic.loadFromOptions({
    clusters: [
      { name: "fixture", server: url, caData: cert.toString("base64") },
    ],
    users: [{ name: "fixture" }],
    contexts: [{ name: "fixture", cluster: "fixture", user: "fixture" }],
    currentContext: "fixture",
  });
  const core = synthetic.makeApiClient(CoreV1Api),
    native = new NamedKubernetesSecrets(core, namespace);
  const cipher = new SessionCipher(randomBytes(32).toString("base64")),
    token = randomBytes(32).toString("hex");
  const app = Fastify({ logger: false, ajv: strictRequestValidation });
  await app.register(
    async (s) => namedSecretController(s, { store: native, token, cipher }),
    { prefix: "/internal/backup/v1/credentials" },
  );
  const peer = new PeerNamedSecrets(
    await app.listen({ host: "127.0.0.1", port: 0 }),
    token,
    cipher,
  );
  return {
    objects,
    cipher,
    native,
    peer,
    core,
    failNextCreate() {
      failCreate = true;
    },
    close: async () => {
      await app.close();
      await kube.close();
    },
  };
}

test("app-owned webhook/versions restore offline through the production Secret controller", async () => {
  const work = await mkdtemp(join(tmpdir(), "evb-cap-"));
  const app = randomUUID(),
    owner = randomUUID(),
    credential = randomUUID(),
    identity = randomUUID(),
    webhook = newAppApiKey();
  const recovery = portableAppCipher(randomBytes(32).toString("base64url"))!;
  const tables = join(work, "artifacts"),
    dir = join(work, "credentials"),
    tx = randomBytes(16).toString("hex");
  await mkdir(tables);
  async function rows(table: string, ...values: unknown[]) {
    const f = await open(join(tables, table + ".rows"), "wx", 0o600);
    try {
      for (const v of values) await writeRecord(f, JSON.stringify(v));
    } finally {
      await f.close();
    }
  }
  await rows("artifacts", { id: app, kind: "dynamic", owner_id: owner });
  await rows("app_api_keys", {
    artifact_id: app,
    owner_id: owner,
    key_hash: appApiKeyHash(webhook),
  });
  await rows("credential_records", {
    id: credential,
    version: 2,
    value_id: identity,
    revoked_at: null,
  });
  await rows(
    "app_credential_bindings",
    ...[1, 2].map((version) => ({
      artifact_id: app,
      credential_id: credential,
      owner_id: owner,
      version,
      value_id: version === 1 ? null : identity,
    })),
  );
  const bindings = await projectionSecrets(tables);
  const fixture = (b: SecretBinding) =>
    b.address.kind === "webhook"
      ? webhook
      : "synthetic-version-" + b.address.version;
  const journal = join(work, "journal");
  try {
    for (const name of ["same-apps", "different-apps"]) {
      const s = await site(name);
      let local = new Map<string, SecretBinding>();
      const adapter = () =>
        new AppCredentialOwner(
          s.peer,
          async () => local,
          journal,
          s.cipher,
          recovery,
        );
      try {
        await s.peer.probe();
        if (name === "same-apps") {
          for (const b of bindings.values())
            await s.native.replace(b.address, null, {
              value: fixture(b),
              valueId: b.valueId ?? null,
            });
          local = bindings;
          await adapter().capture(dir);
          const file = await readFile(join(dir, "values"));
          assert.ok(!file.includes(webhook));
          assert.ok(!file.includes("synthetic-version"));
          const b = [...bindings.values()].find(
            (x) => x.address.kind === "grant" && x.address.version === 2,
          )!;
          const current = await s.native.read(b.address);
          await s.native.replace(b.address, current, {
            value: "later",
            valueId: b.valueId!,
          });
        }
        const before = await adapter().inspect();
        await adapter().stage(dir, { validate: true });
        await adapter().stage(dir, { id: tx });
        await adapter().resolve(tx, false);
        assert.deepEqual(await adapter().inspect(), before);
        await adapter().stage(dir, { id: tx });
        s.failNextCreate();
        await assert.rejects(adapter().resolve(tx, true));
        await adapter().resolve(tx, true);
        await adapter().resolve(tx, true);
        const rec = new MemoryAppApiKeyRecords(),
          scope = { artifactId: app, ownerId: owner };
        await rec.replace(scope, appApiKeyHash(webhook));
        const store = new HashedAppApiKeyStore(
          rec,
          new KubernetesCapabilitySecrets(
            { core: s.core, objects: {} as KubernetesClients["objects"] },
            name,
          ),
        );
        assert.equal(await store.current(scope), webhook);
        assert.equal(await store.verifies(scope, webhook), true);
        const granted = new KubernetesCredentialSecrets({ core: s.core }, name);
        for (const b of bindings.values())
          if (b.address.kind === "grant")
            assert.equal(
              await granted.read(location(b.address).name),
              fixture(b),
            );
        const b = [...bindings.values()][0]!;
        s.objects.get(location(b.address).name)!.metadata!.labels![
          "app.kubernetes.io/managed-by"
        ] = "different-owner";
        await assert.rejects(s.peer.read(b.address));
      } finally {
        await s.close();
      }
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
