import path from "node:path";
import { FleetCli } from "../adapter/fleet-cli.js";
import { FleetMcpDiscovery } from "../adapter/fleet-mcp-discovery.js";
import { fleetEnvironment, fleetHome } from "../model/fleet-home.js";
import { fleetArchitecture } from "../model/fleet-release-files.js";
import type { FleetSettings } from "../model/fleet-settings.js";
import { FleetConnectionSetup } from "../service/fleet-connection-setup.js";
import { FleetClientPublisher } from "../service/fleet-client-publisher.js";
import { FleetRemoteSetup } from "../service/fleet-remote-setup.js";
import { FleetDaemon } from "../service/fleet-daemon.js";
import { FleetHost } from "../service/fleet-host.js";
import { FleetInstaller } from "../service/fleet-installer.js";
import { FleetWorkerSettings } from "../service/fleet-worker-settings.js";
import { KubeConfig, Metrics } from "@kubernetes/client-node";
import { FleetMcpClient } from "../adapter/fleet-mcp-client.js";
import { KubernetesFleetResources } from "../adapter/kubernetes-fleet-resources.js";
import { FleetWorkspaces } from "../service/fleet-workspaces.js";
import type { WorkspaceInstances } from "../../workspace/interface/workspace-instances.js";
import type { WorkspaceStates } from "../../workspace/interface/workspace-activity.js";
import {
  fleetClientFolder,
  fleetGatewayFileName,
  fleetTokenFileName,
} from "@everything/workspace-contracts/mount";

/**
 * Fleet inside this container, the worker settings it keeps on its cluster connection, and, with
 * remote control configured, the publisher of the address and token teammates' `fleet` commands use.
 */
export interface FleetRuntime {
  readonly host: FleetHost;
  readonly clients: FleetClientPublisher | undefined;
  readonly workers: FleetWorkerSettings;
  readonly workspaces: WorkspaceInstances & WorkspaceStates;
}

/** Build a fresh, single-use supervisor. The enrolled host also uses this after a file transfer. */
export function createFleetHost(
  settings: FleetSettings,
  reportFailure: (error: unknown) => void,
  sourceEnvironment: NodeJS.ProcessEnv = process.env,
  manageDaemon = true,
) {
  const home = fleetHome(settings.home);
  const environment = fleetEnvironment(home, sourceEnvironment);
  const commands = new FleetCli(home.executable, environment);
  const host = new FleetHost(
    new FleetInstaller(
      settings.release,
      home.binaries,
      fleetArchitecture(process.arch),
    ),
    new FleetRemoteSetup(home, settings.remote),
    new FleetDaemon(home.executable, environment, home.socket, reportFailure),
    new FleetConnectionSetup(commands, home, settings),
    new FleetMcpDiscovery(home),
    reportFailure,
    manageDaemon,
  );
  return { host, commands, home };
}

/** Assemble Fleet's runtime for this container from the chart's settings. */
export function createFleetRuntime(
  settings: FleetSettings,
  agentsDirectory: string,
  reportFailure: (error: unknown) => void,
  sourceEnvironment: NodeJS.ProcessEnv = process.env,
  manageDaemon = true,
): FleetRuntime {
  const { host, commands, home } = createFleetHost(
    settings,
    reportFailure,
    sourceEnvironment,
    manageDaemon,
  );
  const kube = new KubeConfig();
  kube.loadFromDefault();
  return {
    host,
    clients:
      settings.remote &&
      new FleetClientPublisher(
        home,
        settings.remote.gatewayUrl,
        path.join(agentsDirectory, fleetClientFolder),
        { address: fleetGatewayFileName, token: fleetTokenFileName },
        reportFailure,
      ),
    workers: new FleetWorkerSettings(host, commands),
    workspaces: new FleetWorkspaces(
      new FleetMcpClient(host),
      new KubernetesFleetResources(new Metrics(kube), settings.namespace),
    ),
  };
}
