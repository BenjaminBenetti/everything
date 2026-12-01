import { isDeepStrictEqual } from "node:util";
import { connectionName } from "../../fleet/model/fleet-connection.js";
import {
  checkConnection,
  checkDefinitions,
  localCluster,
  portableSettings,
  preferences,
  type FleetDefinitions,
} from "../model/fleet-definitions.js";
import type { DefinitionMethod } from "./fleet-rpc.js";
interface Rpc {
  call(method: DefinitionMethod, body?: object): Promise<Record<string, any>>;
}
const localFields = new Set([
  "id",
  "displayName",
  "context",
  "namespace",
  "server",
  "clusterUid",
  "storageClass",
  "snapshotClass",
  "sharedStorageClass",
  "cacheStorageClass",
  "createdAt",
  "updatedAt",
  "verifiedAt",
  "revision",
  "allowPrivileged",
  "image",
]);
const unsafeFields = [
  "kubeconfigPaths",
  "extraPath",
  "pluginEnv",
  "podOverridesYaml",
  "serviceAccount",
  "runtimeClass",
  "debugCapabilities",
  "hostGateway",
  "tolerations",
  "nodeSelector",
  "serviceImages",
];
/** Project only the release-managed Fleet connection and reusable definitions through the pinned
 * daemon. Local devices, gateway identity, cluster endpoints, credentials and workers stay local. */
export class FleetDefinitionsService {
  constructor(
    private readonly rpc: Rpc,
    private readonly releaseKubeconfig?: string,
  ) {}
  async state() {
    const hello = await this.rpc.call("Hello", {
      clientVersion: "v3.2.0-beta",
    });
    if (!/^v?3\.2\.0-beta$/.test(hello.serverVersion))
      throw new Error("Unsupported Fleet release.");
    const statuses = (await this.rpc.call("ListKubeClusters")).clusters ?? [];
    if (
      statuses.length !== 1 ||
      statuses[0].cluster?.displayName !== connectionName
    )
      throw new Error("Unclassified Fleet connection.");
    const cluster = statuses[0].cluster;
    if (!cluster.id) throw new Error("Missing local Fleet cluster.");
    for (const field of unsafeFields) {
      const value = cluster[field];
      if (
        field === "kubeconfigPaths" &&
        this.releaseKubeconfig &&
        isDeepStrictEqual(value, [this.releaseKubeconfig])
      )
        continue;
      if (value && (typeof value !== "object" || Object.keys(value).length))
        throw new Error("Custom Fleet execution settings require review.");
    }
    const config = (await this.rpc.call("GetConfig")).config ?? {};
    const fleets = (await this.rpc.call("GetState")).state?.fleets ?? {};
    const image = { ...cluster.image };
    delete image.registry;
    delete image.insecureRegistry;
    if (image.pullSecrets?.length)
      throw new Error("Custom Fleet registry bindings require review.");
    const snapshot: FleetDefinitions = {
      format: 1,
      preferences: preferences(config),
      connection: {
        privileged: cluster.allowPrivileged ?? null,
        defaultBackend: config.defaultBackend ?? 0,
        defaultCluster:
          config.defaultKubeCluster === cluster.id
            ? localCluster
            : (config.defaultKubeCluster ?? ""),
        preferences: {
          ...Object.fromEntries(
            Object.entries(cluster).filter(
              ([k]) => !localFields.has(k) && !unsafeFields.includes(k),
            ),
          ),
          image,
        },
      },
      fleets: Object.keys(fleets)
        .sort()
        .map((key) => {
          const f = fleets[key];
          if (f.name !== key) throw new Error("Inconsistent Fleet identity.");
          return {
            name: key,
            remote: f.remote ?? "",
            settings: portableSettings(f.settings ?? {}, cluster.id),
          };
        }),
    };
    checkDefinitions(snapshot);
    return { snapshot, cluster: cluster.id as string, config, fleets };
  }
  /** Each native RPC reads an atomic saved record. Retry a moving set of portable
   * records without depending on changes to worker membership or runtime status. */
  private async stableState() {
    let previous = await this.state();
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await this.state();
      if (isDeepStrictEqual(previous.snapshot, current.snapshot))
        return current;
      previous = current;
    }
    throw new Error("Fleet definitions changed during the snapshot.");
  }
  async snapshot() {
    return (await this.stableState()).snapshot;
  }
  /** Only empty, locally verified fleet records may be removed. Fleet's own mutation checks
   * again under its lock. A conflicting fleet with workers blocks the preview. */
  async reconcile(incoming: unknown, apply: boolean) {
    checkDefinitions(incoming);
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await this.stableState();
      await this.reconcileOnce(incoming, current, apply);
      if (!apply || isDeepStrictEqual(await this.snapshot(), incoming)) return;
    }
    throw new Error("Fleet definitions changed during replacement.");
  }
  private async reconcileOnce(
    incoming: FleetDefinitions,
    current: Awaited<ReturnType<FleetDefinitionsService["state"]>>,
    apply: boolean,
  ) {
    checkConnection(incoming.connection, current.snapshot.connection);
    const wanted = new Map(incoming.fleets.map((f) => [f.name, f]));
    for (const f of current.snapshot.fleets) {
      const next = wanted.get(f.name);
      if (
        (!next || next.remote !== f.remote) &&
        current.fleets[f.name].instances?.length
      )
        throw new Error(
          "An existing Fleet worker needs its local fleet definition.",
        );
    }
    if (!apply) return;
    for (const f of current.snapshot.fleets) {
      const next = wanted.get(f.name);
      if (!next || next.remote !== f.remote)
        await this.rpc.call("DestroyFleet", { name: f.name });
    }
    for (const f of incoming.fleets) {
      const old = current.snapshot.fleets.find((item) => item.name === f.name);
      if (isDeepStrictEqual(old, f)) continue;
      if (!old || old.remote !== f.remote)
        await this.rpc.call("CreateFleet", { name: f.name, remote: f.remote });
      const settings = { ...f.settings };
      if (settings.agents)
        settings.agents = settings.agents.map((a: Record<string, unknown>) => ({
          ...a,
          ...(a.kubeCluster ? { kubeCluster: current.cluster } : {}),
        }));
      await this.rpc.call("SetFleetSettings", { fleet: f.name, settings });
    }
    if (
      !isDeepStrictEqual(incoming.preferences, current.snapshot.preferences)
    ) {
      const config = (await this.rpc.call("GetConfig")).config ?? {};
      for (const key of Object.keys(preferences(config))) delete config[key];
      await this.rpc.call("SetConfig", {
        config: { ...config, ...incoming.preferences },
      });
    }
  }
}
