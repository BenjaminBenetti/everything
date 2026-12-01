import { createRequire } from "node:module";
import { join } from "node:path";
import assert from "node:assert/strict";
import {
  definitionMethods,
  FleetDefinitionRpc,
} from "../../../../../services/everything/build/backup/adapter/fleet-rpc.js";
import { fleetProtocol } from "../../../../../services/everything/build/backup/model/fleet-protocol.js";
import { FleetDefinitionsService } from "../../../../../services/everything/build/backup/adapter/fleet-definitions.js";
import { serveFleetControl } from "../../../../../services/everything/build/backup/adapter/fleet-control.js";
const require = createRequire(
  new URL("../../../../../services/everything/package.json", import.meta.url),
);
const grpc = require("@grpc/grpc-js"),
  pb = require("protobufjs");
/** Pinned protocol fixture serves nonempty native Fleet state, including fields and workers
 * deliberately invisible to the production decoder. All calls go over a private gRPC socket. */
export async function fleetDefinitions(root, site) {
  const native = pb.parse(
    fleetProtocol
      .replace(
        "message Ignored {}",
        "message Worker { string name = 1; } message Ignored {}",
      )
      .replace("repeated Ignored instances", "repeated Worker instances"),
  ).root;
  const socket = join(root, "fleet.sock"),
    controlPath = join(root, "fleet-private", "control.sock");
  let conflict,
    conflicts = 0;
  const kubeconfig = join(root, "fleet-home/.kube/config");
  const cluster = {
    kubeconfigPaths: [kubeconfig],
    id: "cluster-" + site,
    displayName: "everything",
    namespace: "ns-" + site,
    allowPrivileged: false,
    image: { mode: "registry", registry: site + ".invalid" },
  };
  const config = {
    general: { showHelpText: site === "source" },
    theme: { name: site === "source" ? "Gruvbox Dark" : "Fleet" },
    remoteMcp: {
      gatewayUrl: "http://" + site + ".invalid",
      fleetEnabled: true,
    },
    defaultBackend: 4,
    defaultKubeCluster: cluster.id,
  };
  const state = {
    fleets: {
      team: {
        name: "team",
        remote: "file:///workspace/shared/template",
        settings: {
          agents: [
            {
              name: "builder",
              command: "codex",
              backend: 4,
              kubeCluster: cluster.id,
              systemPrompt: "Work on " + site,
            },
          ],
          triggers: [
            {
              name: "weekly",
              type: "cron",
              agentNames: ["builder"],
              cron: "0 9 * * 1",
              prompt: site,
            },
          ],
        },
        instances: [{ name: "private-worker-" + site }],
      },
    },
  };
  const schema = {},
    handlers = {};
  const methods = {
    Hello: () => ({ serverVersion: "v3.2.0-beta" }),
    GetState: () => ({ state }),
    GetConfig: () => ({ config }),
    ListKubeClusters: () => ({ clusters: [{ cluster }] }),
    SetConfig: ({ config: next }) => {
      Object.assign(config, next);
      return { config };
    },
    SetFleetSettings: async ({ fleet, settings }) => {
      assert.ok(state.fleets[fleet]);
      state.fleets[fleet].settings = settings;
      if (conflict) {
        const action = conflict;
        conflict = undefined;
        conflicts++;
        // Another complete native definition edit wins immediately after this write.
        state.fleets[fleet].settings = { ...settings, triggers: [] };
        await action();
      }
      return {};
    },
    CreateFleet: ({ name, remote }) => {
      state.fleets[name] ??= { name, remote, settings: {}, instances: [] };
      return {};
    },
    DestroyFleet: ({ name }) => {
      assert.equal(state.fleets[name]?.instances?.length ?? 0, 0);
      delete state.fleets[name];
      return {};
    },
  };
  for (const [key, [input, output]] of Object.entries(definitionMethods)) {
    const i = native.lookupType("fleetgrpc." + input),
      o = native.lookupType("fleetgrpc." + output);
    schema[key] = {
      path: "/fleetgrpc.FleetService/" + key,
      requestStream: false,
      responseStream: false,
      requestDeserialize: (b) => i.toObject(i.decode(b)),
      responseSerialize: (v) => Buffer.from(o.encode(o.fromObject(v)).finish()),
    };
    handlers[key] = async (call, cb) => {
      try {
        cb(null, await methods[key](call.request));
      } catch (err) {
        cb(err);
      }
    };
  }
  const server = new grpc.Server();
  server.addService(schema, handlers);
  await new Promise((resolve, reject) =>
    server.bindAsync(
      "unix:" + socket,
      grpc.ServerCredentials.createInsecure(),
      (e) => (e ? reject(e) : resolve()),
    ),
  );
  const rpc = new FleetDefinitionRpc(socket),
    service = new FleetDefinitionsService(rpc, kubeconfig);
  const control = await serveFleetControl(controlPath, service);
  const snap = await service.snapshot();
  assert.ok(!JSON.stringify(snap).includes("private-worker-"));
  assert.ok(!JSON.stringify(snap).includes(site + ".invalid"));
  await assert.rejects(
    () => service.reconcile({ ...snap, fleets: [] }, false),
    /worker/,
  );
  const bad = structuredClone(snap);
  bad.fleets[0].settings.triggers[0].script = "arbitrary hook";
  await assert.rejects(() => service.reconcile(bad, true), /unsupported/);
  return {
    state,
    config,
    cluster,
    controlPath,
    conflictOnce(fn) {
      conflict = fn;
    },
    conflicts: () => conflicts,
    async close() {
      rpc.close();
      await new Promise((r) => control.close(r));
      server.forceShutdown();
    },
  };
}
