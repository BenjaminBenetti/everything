import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { diskController } from "../../../../../services/artifact/build/backup/controller/disk-controller.js";
import { AppWriterGate } from "../../../../../services/artifact/build/backup/adapter/app-writer-gate.js";
import { DiskControl } from "../../../../../services/artifact/build/backup/adapter/disk-control.js";
import { KubernetesAppWriters } from "../../../../../services/artifact/build/backup/adapter/kubernetes-app-writers.js";
import { activeDisk } from "../../../../../services/artifact/build/backup/model/disk-binding.js";
import {
  diskClaimName,
  artifactResourceName,
  artifactLabels,
  managerName,
} from "../../../../../services/artifact/build/cluster/model/cluster-names.js";
const require = createRequire(
  new URL("../../../../../services/artifact/package.json", import.meta.url),
);
const Fastify = require("fastify");

/** A local claim provisioner and StatefulSet controller for the fixture. Reader pod creation
 * starts the real Go mounted-disk handler; it receives only that claim's directory. */
export async function appVolumes(
  root,
  bin,
  app,
  owner,
  db,
  initial,
  registerService,
) {
  const namespace = "fixture-apps",
    name = artifactResourceName(app),
    claim = diskClaimName(app);
  const key = randomBytes(32).toString("hex"),
    claims = new Map(),
    sets = new Map(),
    services = new Map();
  const labels = {
    [artifactLabels.managedBy]: managerName,
    [artifactLabels.artifactId]: app,
  };
  let rv = 0,
    reader,
    port,
    online = true;
  function metadata(type, name, extra = {}) {
    return {
      apiVersion: "v1",
      kind: type,
      metadata: {
        name,
        namespace,
        uid: randomUUID(),
        resourceVersion: String(++rv),
        labels: extra,
      },
    };
  }
  const controller = metadata("StatefulSet", name, labels);
  controller.spec = { replicas: 1 };
  sets.set(name, controller);
  const disk = metadata("PersistentVolumeClaim", claim, labels);
  disk.spec = {
    accessModes: ["ReadWriteOnce"],
    resources: { requests: { storage: "1Gi" } },
  };
  claims.set(claim, disk);
  const dir = (p) => join(root, "claims", p);
  await mkdir(dir(claim), { recursive: true });
  await writeFile(join(dir(claim), "user.txt"), initial);
  const missing = () => {
    throw Object.assign(new Error("absent fixture object"), { code: 404 });
  };
  const get = (map, name) => structuredClone(map.get(name) ?? missing());
  const filtered = (map, selector) =>
    [...map.values()]
      .filter(
        (o) =>
          !selector ||
          selector.split(",").every((term) => {
            const [k, v] = term.split("=");
            return o.metadata.labels[k] === v;
          }),
      )
      .map((o) => structuredClone(o));
  const k = {
    batch: { listNamespacedJob: async () => ({ items: [] }) },
    core: {
      listNamespacedPod: async ({ namespace: n }) => ({
        items:
          n === namespace && online
            ? [
                {
                  metadata: { labels },
                  spec: {
                    volumes: [
                      {
                        name: "data",
                        persistentVolumeClaim: {
                          claimName: activeDisk(app, claims.get(claim)),
                        },
                      },
                    ],
                  },
                },
              ]
            : [],
      }),
      listNamespacedPersistentVolumeClaim: async ({ labelSelector }) => ({
        items: filtered(claims, labelSelector),
      }),
      readNamespacedPersistentVolumeClaim: async ({ name }) =>
        get(claims, name),
      createNamespacedPersistentVolumeClaim: async ({ body }) => {
        const n = body.metadata.name;
        if (claims.has(n))
          throw Object.assign(new Error("exists"), { code: 409 });
        Object.assign(body.metadata, {
          uid: randomUUID(),
          resourceVersion: String(++rv),
        });
        claims.set(n, structuredClone(body));
        await mkdir(dir(n));
        return body;
      },
      deleteNamespacedPersistentVolumeClaim: async ({ name, body }) => {
        assert.equal(body.preconditions.uid, claims.get(name)?.metadata.uid);
        claims.delete(name);
      },
      replaceNamespacedPersistentVolumeClaim: async ({ name, body }) => {
        assert.equal(
          claims.get(name)?.metadata.resourceVersion,
          body.metadata.resourceVersion,
        );
        body.metadata.resourceVersion = String(++rv);
        claims.set(name, structuredClone(body));
        return body;
      },
      listNamespacedService: async ({ labelSelector }) => ({
        items: filtered(services, labelSelector),
      }),
      readNamespacedService: async ({ name }) => get(services, name),
      createNamespacedService: async ({ body }) => {
        body.metadata.uid = randomUUID();
        services.set(body.metadata.name, structuredClone(body));
        await registerService?.(body.metadata.name + "." + namespace + ".svc");
        return body;
      },
      deleteNamespacedService: async ({ name, body }) => {
        assert.equal(body.preconditions.uid, services.get(name)?.metadata.uid);
        services.delete(name);
      },
    },
    apps: {
      listNamespacedDeployment: async () => ({ items: [] }),
      listNamespacedStatefulSet: async ({ labelSelector }) => ({
        items: filtered(sets, labelSelector),
      }),
      readNamespacedStatefulSet: async ({ name }) => get(sets, name),
      replaceNamespacedStatefulSet: async ({ body }) => {
        assert.equal(body.metadata.uid, controller.metadata.uid);
        online = body.spec.replicas === 1;
        sets.set(name, structuredClone(body));
        return body;
      },
      createNamespacedStatefulSet: async ({ body }) => {
        const spec = body.spec.template.spec,
          c = spec.containers[0],
          pvc = spec.volumes[0].persistentVolumeClaim;
        assert.equal(spec.automountServiceAccountToken, false);
        assert.deepEqual(c.command, ["/usr/local/bin/backup-disk"]);
        assert.ok(claims.has(pvc.claimName));
        assert.equal(online, false);
        const env = Object.fromEntries(c.env.map((e) => [e.name, e.value]));
        reader = spawn(
          bin,
          [
            "disk",
            dir(pvc.claimName),
            join(root, "scratch"),
            env.BACKUP_DISK_ROLE,
          ],
          {
            env: { FIXTURE_READER_TOKEN: env.BACKUP_DISK_TOKEN },
            stdio: ["ignore", "pipe", "inherit"],
          },
        );
        const lines = createInterface({ input: reader.stdout });
        const [address] = await once(lines, "line");
        lines.close();
        port = Number(address.split(":")[1]);
        body.metadata.uid = randomUUID();
        body.status = { readyReplicas: 1 };
        sets.set(body.metadata.name, structuredClone(body));
        return body;
      },
      deleteNamespacedStatefulSet: async ({ name, body }) => {
        assert.equal(sets.get(name)?.metadata.uid, body.preconditions.uid);
        sets.delete(name);
        if (reader) {
          const exited = once(reader, "exit");
          reader.kill();
          await exited;
          reader = undefined;
        }
        port = undefined;
      },
    },
  };
  const ids = async () => new Set([app]);
  let disks;
  const writers = new KubernetesAppWriters(
    k,
    namespace,
    "fixture-builds",
    ids,
    async () => {
      online = true;
      controller.spec.replicas = 1;
      sets.set(name, controller);
    },
    (id) => disks.cleanReaders(id),
  );
  const gate = new AppWriterGate(join(root, "app-fence"), writers);
  await gate.initialize();
  disks = new DiskControl(
    k,
    {
      namespace,
      image: "fixture.invalid/everything-backup:v1",
      storageClassName: "",
      token: key,
    },
    () =>
      db.query(
        "SELECT id,owner_id,running,disk_gi,live_deployment FROM artifacts WHERE kind='dynamic' ORDER BY id",
      ),
    (id) => gate.held(id),
  );
  const api = Fastify({ logger: false });
  gate.register(api, true);
  await api.register(
    (s) => diskController(s, { token: key, disks, writers: gate }),
    { prefix: "/internal/backup/v1/disks" },
  );
  const proxy = createServer((req, res) => {
    if (!port) {
      res.writeHead(503).end();
      return;
    }
    const forward = request(
      {
        host: "127.0.0.1",
        port,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (r) => {
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      },
    );
    forward.on("error", () => res.destroy());
    req.pipe(forward);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  return {
    key,
    url: await api.listen({ host: "127.0.0.1", port: 0 }),
    reader: "http://127.0.0.1:" + proxy.address().port,
    active: () => dir(activeDisk(app, claims.get(claim))),
    close: async () => {
      if (reader) reader.kill();
      await api.close();
      await new Promise((r) => proxy.close(r));
    },
  };
}
