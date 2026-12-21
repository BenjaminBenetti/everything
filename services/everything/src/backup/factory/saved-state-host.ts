import type { DataSource } from "typeorm";
import type { ReadinessCheck } from "../../health/controller/health-controller.js";
import type { SessionOperations } from "../../session/interface/session-operations.js";
import type { BackupConfig } from "../controller/backup-controller.js";
import type { SavedStateRuntime } from "../adapter/saved-state-runtime.js";
import { openSavedStateWriters } from "../adapter/saved-state-writers.js";
import type { WorkspaceClaimWriters } from "../adapter/workspace-writers.js";
import { savedStateApplication } from "./saved-state-application.js";

interface HostSettings {
  backup: BackupConfig;
  publicOrigin: string;
  journal: string;
  controlSocket: string;
  beforeResume?: () => Promise<void>;
}

/** Load the durable decision before admitting writers. The operator listener, local control
 * socket and process supervisor share one lifetime across startup, replacement and shutdown. */
export async function openSavedStateHost(
  settings: HostSettings,
  database: DataSource,
  sessions: SessionOperations,
  runtime: SavedStateRuntime,
  workloads: WorkspaceClaimWriters,
  ordinaryReadiness: ReadinessCheck,
) {
  const writers = await openSavedStateWriters(
    runtime,
    database,
    workloads,
    settings.journal,
    settings.beforeResume,
  );
  const endpoint = await writers.serve(settings.controlSocket);
  const app = await savedStateApplication(
    settings.backup,
    sessions,
    settings.publicOrigin,
    async () => {
      if (!writers.held) await ordinaryReadiness();
    },
  );
  app.addHook("onClose", async () => {
    await new Promise<void>((resolve, reject) =>
      endpoint.close((err) => (err ? reject(err) : resolve())),
    );
    await runtime.park();
  });
  return { app, writers };
}
