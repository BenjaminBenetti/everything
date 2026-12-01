import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import Fastify from "fastify";
import { CoreV1Api, KubeConfig, type V1Secret } from "@kubernetes/client-node";
import { SessionCipher } from "@everything/security/session-cipher";
import { strictRequestValidation } from "../../http/config/request-validation.js";
import { NamedKubernetesSecrets } from "../adapter/named-kubernetes-secrets.js";
import { PeerNamedSecrets } from "../adapter/peer-named-secrets.js";
import { namedSecretController } from "../controller/named-secret-controller.js";
/** Protocol fixture implements only named Secret requests with immutable values and UID/RV checks.
 * An unscoped list, a different namespace or an unexpected API path has no matching handler. */
export async function secretSite(namespace: string) {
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
  const keyBytes = randomBytes(32);
  const cipher = new SessionCipher(keyBytes.toString("base64")),
    token = randomBytes(32).toString("hex");
  const app = Fastify({ logger: false, ajv: strictRequestValidation });
  await app.register(
    async (s) => namedSecretController(s, { store: native, token, cipher }),
    { prefix: "/internal/backup/v1/credentials" },
  );
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const peer = new PeerNamedSecrets(origin, token, cipher);
  return {
    origin,
    token,
    keyHex: keyBytes.toString("hex"),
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
