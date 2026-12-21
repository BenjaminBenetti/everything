import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import type {
  V1PersistentVolumeClaim,
  V1StatefulSet,
  V1Service,
  V1Pod,
} from "@kubernetes/client-node";
import type { KubernetesClients } from "../../cluster/factory/kubernetes-client.js";
import {
  artifactLabels,
  artifactResourceName,
  diskClaimName,
  managerName,
} from "../../cluster/model/cluster-names.js";
import { activeDisk, shadowName } from "../model/disk-binding.js";
import { AppWriterGate } from "../adapter/app-writer-gate.js";
import { KubernetesAppWriters } from "../adapter/kubernetes-app-writers.js";
import { DiskControl } from "../adapter/disk-control.js";

test("an active app writer drains, stays fenced after restart, and resumes on its selected disk", async () => {
  const root = await mkdtemp(join(tmpdir(), "evb-writer-")),
    namespace = "fixture-apps",
    app = randomUUID(),
    id = randomBytes(16).toString("hex"),
    name = artifactResourceName(app),
    claim = diskClaimName(app);
  const labels = {
    [artifactLabels.managedBy]: managerName,
    [artifactLabels.artifactId]: app,
  };
  const sets = new Map<string, V1StatefulSet>(),
    services = new Map<string, V1Service>(),
    claims = new Map<string, V1PersistentVolumeClaim>();
  const missing = () => {
    throw Object.assign(new Error("not found"), { code: 404 });
  };
  let version = 0,
    writer: Worker | undefined;
  const controller = {
    metadata: {
      name,
      namespace,
      uid: randomUUID(),
      resourceVersion: String(++version),
      labels,
    },
    spec: {
      replicas: 1,
      serviceName: name,
      selector: { matchLabels: labels },
      template: { metadata: { labels }, spec: { containers: [] } },
    },
  } as V1StatefulSet;
  sets.set(name, controller);
  claims.set(claim, {
    metadata: {
      name: claim,
      namespace,
      uid: randomUUID(),
      resourceVersion: String(++version),
      labels,
    },
    spec: {
      accessModes: ["ReadWriteOnce"],
      resources: { requests: { storage: "1Gi" } },
    },
  });
  const volumeFile = (p: string) => join(root, p + ".counter");
  async function start() {
    const active = activeDisk(app, claims.get(claim)!);
    writer = new Worker(
      'const {workerData,parentPort}=require("node:worker_threads"); const fs=require("node:fs");const tick=()=>fs.appendFileSync(workerData,"x");tick();parentPort.postMessage("ready");setInterval(tick,12)',
      { eval: true, workerData: volumeFile(active) },
    );
    await once(writer, "message");
  }
  let unknown = false;
  const k = {
    batch: { listNamespacedJob: async () => ({ items: [] }) },
    apps: {
      listNamespacedDeployment: async () => ({ items: [] }),
      listNamespacedStatefulSet: async ({
        labelSelector,
      }: {
        labelSelector?: string;
      }) => ({
        items: labelSelector
          ? [...sets.values()].filter((s) => s.metadata?.name !== name)
          : [...sets.values()],
      }),
      readNamespacedStatefulSet: async ({ name }: { name: string }) =>
        structuredClone(sets.get(name) ?? missing()),
      replaceNamespacedStatefulSet: async ({
        body,
      }: {
        body: V1StatefulSet;
      }) => {
        assert.equal(body.metadata?.uid, controller.metadata?.uid);
        sets.set(name, structuredClone(body));
        if (body.spec?.replicas === 0) {
          await writer?.terminate();
          writer = undefined;
        } else await start();
      },
      createNamespacedStatefulSet: async ({
        body,
      }: {
        body: V1StatefulSet;
      }) => {
        const pod = body.spec!.template.spec!;
        assert.equal(pod.automountServiceAccountToken, false);
        assert.equal(pod.securityContext?.runAsNonRoot, true);
        assert.equal(
          pod.securityContext?.seccompProfile?.type,
          "RuntimeDefault",
        );
        const context = pod.containers[0]!.securityContext;
        assert.notEqual(context?.privileged, true);
        assert.equal(context?.allowPrivilegeEscalation, false);
        assert.deepEqual(context?.capabilities, { drop: ["ALL"] });
        assert.deepEqual(body.spec?.template.spec?.containers[0]?.command, [
          "/usr/local/bin/backup-disk",
        ]);
        assert.equal(
          body.spec?.template.spec?.containers[0]?.image,
          "fixture.invalid/backup:v1",
        );
        assert.deepEqual(
          body.spec?.template.spec?.volumes?.map((v) => v.name),
          ["data", "scratch"],
        );
        body.metadata!.uid = randomUUID();
        body.status = { replicas: 1, readyReplicas: 1 };
        sets.set(body.metadata!.name!, body);
      },
      deleteNamespacedStatefulSet: async ({
        name,
        body,
      }: {
        name: string;
        body: { preconditions: { uid: string } };
      }) => {
        assert.equal(sets.get(name)?.metadata?.uid, body.preconditions.uid);
        sets.delete(name);
      },
    },
    core: {
      listNamespacedPod: async ({ namespace: n }: { namespace: string }) => ({
        items:
          n !== namespace
            ? []
            : [
                ...(writer
                  ? [
                      {
                        metadata: { labels },
                        spec: {
                          containers: [],
                          volumes: [
                            {
                              name: "data",
                              persistentVolumeClaim: { claimName: claim },
                            },
                          ],
                        },
                      } as V1Pod,
                    ]
                  : []),
                ...(unknown ? [{ metadata: { labels: {} } }] : []),
              ],
      }),
      listNamespacedPersistentVolumeClaim: async () => ({
        items: [...claims.values()].map((v) => structuredClone(v)),
      }),
      readNamespacedPersistentVolumeClaim: async ({ name }: { name: string }) =>
        structuredClone(claims.get(name) ?? missing()),
      createNamespacedPersistentVolumeClaim: async ({
        body,
      }: {
        body: V1PersistentVolumeClaim;
      }) => {
        assert.ok(!claims.has(body.metadata!.name!));
        Object.assign(body.metadata!, {
          uid: randomUUID(),
          resourceVersion: String(++version),
        });
        claims.set(body.metadata!.name!, structuredClone(body));
        return body;
      },
      replaceNamespacedPersistentVolumeClaim: async ({
        name,
        body,
      }: {
        name: string;
        body: V1PersistentVolumeClaim;
      }) => {
        assert.equal(
          body.metadata?.resourceVersion,
          claims.get(name)?.metadata?.resourceVersion,
        );
        body.metadata!.resourceVersion = String(++version);
        claims.set(name, structuredClone(body));
        return body;
      },
      deleteNamespacedPersistentVolumeClaim: async ({
        name,
        body,
      }: {
        name: string;
        body: { preconditions: { uid: string } };
      }) => {
        assert.equal(body.preconditions.uid, claims.get(name)?.metadata?.uid);
        claims.delete(name);
      },
      listNamespacedService: async () => ({ items: [...services.values()] }),
      readNamespacedService: async ({ name }: { name: string }) =>
        structuredClone(services.get(name) ?? missing()),
      createNamespacedService: async ({ body }: { body: V1Service }) => {
        body.metadata!.uid = randomUUID();
        services.set(body.metadata!.name!, body);
      },
      deleteNamespacedService: async ({ name }: { name: string }) => {
        services.delete(name);
      },
    },
  } as unknown as KubernetesClients;
  let gate: AppWriterGate;
  const disks = new DiskControl(
    k,
    {
      namespace,
      image: "fixture.invalid/backup:v1",
      storageClassName: "",
      token: randomBytes(32).toString("hex"),
    },
    async () => [
      {
        id: app,
        owner_id: "human",
        running: true,
        disk_gi: 1,
        live_deployment: 1,
      },
    ],
    (v) => gate.held(v),
  );
  const workload = new KubernetesAppWriters(
    k,
    namespace,
    "fixture-builds",
    async () => new Set([app]),
    async () => {
      await start();
    },
    (v) => disks.cleanReaders(v),
  );
  gate = new AppWriterGate(join(root, "journal"), workload);
  await gate.initialize();
  const api = Fastify();
  gate.register(api, false);
  let calls = 0;
  api.post("/write", async () => {
    calls++;
    return {};
  });
  try {
    await start();
    await delay(35);
    assert.ok((await readFile(volumeFile(claim))).length >= 2);
    assert.equal(
      (await api.inject({ method: "POST", url: "/write" })).statusCode,
      200,
    );
    unknown = true;
    await assert.rejects(gate.pause(id));
    await gate.resume(id, false);
    unknown = false;
    await gate.pause(id);
    const frozen = await readFile(volumeFile(claim));
    await delay(40);
    assert.deepEqual(await readFile(volumeFile(claim)), frozen);
    assert.equal(writer, undefined);
    assert.equal(
      (await api.inject({ method: "POST", url: "/write" })).statusCode,
      503,
    );
    assert.equal(calls, 1);
    gate = new AppWriterGate(join(root, "journal"), workload);
    await gate.initialize();
    assert.equal(gate.held(id), true);
    const [info] = await disks.list(id);
    assert.equal(info?.app, app);
    const cmd = {
      id,
      app,
      gi: 1,
      mode: "populate" as const,
      anchor: info!.anchor,
    };
    await disks.open(cmd);
    await disks.close(cmd);
    assert.equal(activeDisk(app, claims.get(claim)!), claim);
    await disks.resolve(cmd, false);
    assert.equal(claims.size, 1);
    await disks.open(cmd);
    await disks.close(cmd);
    await disks.resolve(cmd, true);
    await disks.resolve(cmd, true);
    assert.equal(activeDisk(app, claims.get(claim)!), shadowName(app, id));
    await gate.resume(id, true);
    await delay(40);
    assert.ok((await readFile(volumeFile(shadowName(app, id)))).length >= 2);
    assert.deepEqual(await readFile(volumeFile(claim)), frozen);
  } finally {
    await writer?.terminate();
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
});
