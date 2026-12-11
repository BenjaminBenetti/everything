/** Wire limits for the dedicated Settings transfer. Each binary part fits a typical ingress request. */
export const backupLimits = {
  partBytes: 512 * 1024,
  archiveBytes: 64 * 1024 ** 3,
  recoveryKeyLength: 43,
  /** Backup passwords are counted in Unicode characters (code points) after NFC. */
  passwordMinCharacters: 12,
  passwordMaxCharacters: 256,
  /** Bounds the raw input before it is normalized and checked precisely. */
  passwordInputCharacters: 1024,
} as const;

/** A canonical recovery key: 43 base64url characters encoding exactly 32 bytes. The last
 * character carries two padding bits, which must be zero, as the helper's strict decoder requires. */
export const recoveryKeyPattern = "^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$";
export function isRecoveryKey(key: string): boolean {
  return new RegExp(recoveryKeyPattern).test(key);
}

/** How a backup file is protected. A recovery key writes format 1, a backup password format 2. */
export type BackupProtection = "password" | "recovery-key";

/** Why a backup password can't be used. */
export type BackupPasswordProblem = "short" | "long" | "control" | "malformed";

/** The form Settings sends and the helper derives from: Unicode NFC, so canonically equivalent
 * input unlocks the same file on any device. Nothing is trimmed, truncated or case-folded. */
export function normalizeBackupPassword(password: string): string {
  return password.normalize("NFC");
}

/** Counts Unicode characters (code points), as the helper does. */
export function backupPasswordLength(password: string): number {
  let characters = 0;
  for (const _ of password) characters++;
  return characters;
}

/** Checks a normalized password against format 2's bounds. The helper applies the same rules. */
export function backupPasswordProblem(
  password: string,
): BackupPasswordProblem | undefined {
  if (/\p{Cs}/u.test(password)) return "malformed";
  if (/\p{Cc}/u.test(password)) return "control";
  const characters = backupPasswordLength(password);
  if (characters < backupLimits.passwordMinCharacters) return "short";
  if (characters > backupLimits.passwordMaxCharacters) return "long";
  return undefined;
}

/** Bytes needed to recognize a backup file's format. */
export const backupMagicBytes = 8;

/** Recognizes a file by its first eight bytes, `EVRYBAK` and a format number, so the operator is
 * asked for the credential the file actually needs. The helper enforces the same match. */
export function backupFileFormat(
  head: Uint8Array,
): BackupProtection | "newer" | "unrecognized" {
  const prefix = "EVRYBAK";
  if (head.length < backupMagicBytes) return "unrecognized";
  for (let i = 0; i < prefix.length; i++)
    if (head[i] !== prefix.charCodeAt(i)) return "unrecognized";
  if (head[7] === 1) return "recovery-key";
  if (head[7] === 2) return "password";
  return head[7]! > 2 ? "newer" : "unrecognized";
}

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
    | "version"
    | "integrity"
    | "password"
    | "password-required"
    | "recovery-key-required"
    | "space"
    | "timeout"
    | "activation"
    | "storage";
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
  protection?: BackupProtection;
}
