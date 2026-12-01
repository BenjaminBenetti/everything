/** Wire limits for the dedicated Settings transfer. Each binary part fits a typical ingress request. */
export const backupLimits = {
  partBytes: 512 * 1024,
  archiveBytes: 64 * 1024 ** 3,
  recoveryKeyLength: 43,
} as const;

/** Only these release-owned category identifiers may reach a browser. */
export const backupStores = [
  "runtime",
  "workspace-runtime",
  "everything",
  "workspaces",
  "artifacts",
  "content",
  "images",
  "app-disks",
  "app-databases",
  "credentials",
  "realm",
  "fleet-definitions",
  "telemetry",
] as const;
export type BackupStore = (typeof backupStores)[number];
export function isBackupStore(name: unknown): name is BackupStore {
  return backupStores.some((store) => name === store);
}

/** Counts for one named storage category on disk. */
export interface BackupTotals {
  files: number;
  directories: number;
  bytes: number;
}

/** Non-secret progress for the browser session which initiated the operation. */
export interface BackupStatus {
  store?: BackupStore;
  phase:
    | "unavailable"
    | "idle"
    | "upload"
    | "exporting"
    | "checking"
    | "review"
    | "restoring"
    | "download"
    | "restored"
    | "cancelling"
    | "failed"
    | "cleanup-required"
    | "restored-cleanup-required"
    | "recovery-required";
  reason?:
    "version" | "integrity" | "space" | "timeout" | "activation" | "storage";
  received?: number;
  size?: number;
  inventory?: {
    version: number;
    stores: Record<string, BackupTotals>;
    sha256: string;
  };
  review?: {
    existing: Record<string, BackupTotals>;
    requiredBytes: number;
    availableBytes: number;
    diskBytes?: number;
    reconnect: string[];
  };
  confirmation?: string;
}
