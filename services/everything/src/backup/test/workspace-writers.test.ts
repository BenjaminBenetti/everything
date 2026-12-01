import assert from "node:assert/strict";
import test from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import {
  WorkspaceClaimWriters,
  WorkspaceWriterGate,
} from "../adapter/workspace-writers.js";
import {
  workspaceLabels,
  workspaceManager,
  workspaceResourceName,
} from "../../workspace/model/workspace-access.js";

test("workspace control drains a writing process, survives restart and rejects unknown mounts", async () => {
  const root = await mkdtemp(join(tmpdir(), "workspace-control-")),
    file = join(root, "activity");
  const id = "10000000-0000-4000-a000-000000000001",
    decision = "00000000000000000000000000000001",
    name = workspaceResourceName(id);
  const labels = {
    [workspaceLabels.manager]: workspaceManager,
    [workspaceLabels.identity]: id,
  };
  const volumes = [
    {
      name: "workspace",
      persistentVolumeClaim: { claimName: "local-workspace" },
    },
  ];
  let revision = 1,
    replicas = 1,
    unknown = false,
    paused = false,
    processWriter: ChildProcess | undefined;
  async function startWriter() {
    processWriter = spawn(
      process.execPath,
      [
        "-e",
        'const fs=require("node:fs");function write(){fs.appendFileSync(process.argv[1],"x")};write();process.stdout.write("ready");setInterval(write,10)',
        file,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    await once(processWriter.stdout!, "data");
  }
  async function stopWriter() {
    if (processWriter) {
      const ended = once(processWriter, "exit");
      processWriter.kill();
      await ended;
      processWriter = undefined;
    }
  }
  const sts = () => ({
    metadata: {
      name,
      uid: "teammate-uid",
      resourceVersion: String(revision),
      labels,
    },
    spec: { replicas, template: { spec: { volumes } } },
  });
  const clients = {
    listNamespacedStatefulSet: async () => ({ items: [sts()] }),
    readNamespacedStatefulSet: async () => sts(),
    patchNamespacedStatefulSet: async ({
      body,
    }: {
      body: { op: string; path: string; value: unknown }[];
    }) => {
      assert.deepEqual(body.slice(0, 2), [
        { op: "test", path: "/metadata/uid", value: "teammate-uid" },
        {
          op: "test",
          path: "/metadata/resourceVersion",
          value: String(revision),
        },
      ]);
      assert.ok(body[2]);
      assert.equal(body[2].path, "/spec/replicas");
      replicas = Number(body[2].value);
      revision++;
      if (replicas === 0) await stopWriter();
      else await startWriter();
      return sts();
    },
  };
  const core = {
    listNamespacedPod: async () => ({
      items: [
        ...(processWriter
          ? [
              {
                metadata: {
                  name: name + "-0",
                  labels,
                  ownerReferences: [
                    {
                      kind: "StatefulSet",
                      name,
                      uid: "teammate-uid",
                      controller: true,
                    },
                  ],
                },
                spec: { volumes },
              },
            ]
          : []),
        ...(unknown
          ? [{ metadata: { name: "unclassified" }, spec: { volumes } }]
          : []),
      ],
    }),
  };
  const writers = new WorkspaceClaimWriters(
    clients as unknown as ConstructorParameters<
      typeof WorkspaceClaimWriters
    >[0],
    core as unknown as ConstructorParameters<typeof WorkspaceClaimWriters>[1],
    "isolated",
    "local-workspace",
  );
  const journal = join(root, "journal");
  const gate = () =>
    new WorkspaceWriterGate(
      writers,
      {
        async park() {
          paused = true;
        },
        unpark() {
          paused = false;
        },
      },
      journal,
    );
  try {
    await mkdir(journal);
    await startWriter();
    const before = (await stat(file)).size;
    await sleep(50);
    assert.ok((await stat(file)).size > before);
    let g = gate();
    await g.load();
    await g.change("pause", decision, false);
    assert.equal(paused, true);
    const held = (await stat(file)).size;
    await sleep(50);
    assert.equal((await stat(file)).size, held);
    g = gate();
    await g.load();
    assert.equal(paused, true);
    await assert.rejects(
      g.change("resume", "11111111111111111111111111111111", false),
    );
    await g.change("resume", decision, false);
    assert.equal(paused, false);
    assert.ok((await stat(file)).size > held);
    unknown = true;
    await assert.rejects(g.change("probe", "", false), /unknown pod/);
  } finally {
    await stopWriter();
    await rm(root, { recursive: true, force: true });
  }
});
