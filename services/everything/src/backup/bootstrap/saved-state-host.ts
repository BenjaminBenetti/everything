import { parkWorkspaceWrites } from "../adapter/workspace-retirement.js";
import { sshAgentHostSocket } from "@everything/workspace-contracts/mount";
import { loadApplicationConfig } from "../../application/config/application-config.js";
import { createFleetRuntime } from "../../fleet/factory/fleet-runtime.js";
import { fleetHome } from "../../fleet/model/fleet-home.js";
import { createApplicationDatabase } from "../../persistence/factory/application-database.js";
import { createWorkspacePodClients } from "../../workspace/adapter/kubernetes-workspace-pods.js";
import { serveFleetControl } from "../adapter/fleet-control.js";
import { FleetDefinitionsService } from "../adapter/fleet-definitions.js";
import { FleetDefinitionRpc } from "../adapter/fleet-rpc.js";
import {
  ordinaryApplication,
  SavedStateRuntime,
} from "../adapter/saved-state-runtime.js";
import { openSavedStateHost } from "../factory/saved-state-host.js";
import { WorkspaceClaimWriters } from "../adapter/workspace-writers.js";
import { savedStateSessions } from "../factory/saved-state-application.js";

/** Everything's enrolled entry point. Only the ordinary API and its local tools belong to
 * the replaceable generation. Fleet and operator Settings remain independently reachable. */
async function main() {
  process.umask(0o077);
  const config = loadApplicationConfig(process.env);
  const workspaceSocket = process.env.BACKUP_WORKSPACE_CONTROL,
    fleetSocket = process.env.BACKUP_FLEET_CONTROL;
  if (!workspaceSocket || !fleetSocket || !config.backup)
    throw new Error("Missing backup enrollment.");
  const database = createApplicationDatabase(config);
  await database.initialize();
  const { sessions, authentication } = savedStateSessions(config, database);
  const runtime = new SavedStateRuntime(
    ordinaryApplication,
    parkWorkspaceWrites,
  );
  const clients = createWorkspacePodClients();
  const workloads = new WorkspaceClaimWriters(
    clients.apps,
    clients.core,
    config.workspacePods.namespace,
    config.workspacePods.claimName,
  );
  const { host: fleet } = createFleetRuntime(
    config.fleet,
    config.agentsDirectory,
    () => console.warn("Fleet startup will retry."),
    { ...process.env, SSH_AUTH_SOCK: sshAgentHostSocket },
  );
  fleet.start();
  const rpc = new FleetDefinitionRpc(fleetHome(config.fleet.home).socket);
  const definitions = await serveFleetControl(
    fleetSocket,
    new FleetDefinitionsService(rpc, fleetHome(config.fleet.home).kubeconfig),
  );
  const { app } = await openSavedStateHost(
    {
      backup: { ...config.backup, authentication },
      publicOrigin: config.publicOrigin,
      journal: "/workspace-maintenance/private",
      controlSocket: workspaceSocket,
    },
    database,
    sessions,
    runtime,
    workloads,
    async () => {
      const response = await fetch(
        "http://127.0.0.1:" + config.port + "/health/ready",
        { signal: AbortSignal.timeout(1500) },
      );
      await response.body?.cancel();
      if (!response.ok) throw new Error("Everything is starting.");
    },
  );
  async function stop() {
    try {
      await app.close();
    } finally {
      definitions.close();
      rpc.close();
      await fleet.close();
      await database.destroy();
    }
  }
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, () => void stop());
  await app.listen({ port: 8084, host: "0.0.0.0" });
}
main().catch(() => {
  console.error("The saved-state controller could not start.");
  process.exit(1);
});
