import {
  backupFileFormat,
  backupMagicBytes,
  isBackupStore,
  type BackupStatus,
} from "@everything/settings-contracts/backup";

/** Calls are same-origin POSTs. Backup passwords, recovery keys and credentials never appear in a
 * URL or cache. */
export async function backupRequest(
  operation:
    "status" | "export" | "import" | "part" | "prepare" | "replace" | "cancel",
  body?: object | Blob,
  signal?: AbortSignal,
  offset?: number,
): Promise<Response> {
  return fetch(
    "/v1/settings/backup/" +
      operation +
      (offset === undefined ? "" : "?offset=" + offset),
    {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      ...(signal ? { signal } : {}),
      ...(body
        ? {
            headers: {
              "Content-Type":
                body instanceof Blob
                  ? "application/octet-stream"
                  : "application/json",
            },
            body: body instanceof Blob ? body : JSON.stringify(body),
          }
        : {}),
    },
  );
}

export async function readBackupStatus(
  signal?: AbortSignal,
): Promise<BackupStatus | "unavailable" | "restricted"> {
  const res = await backupRequest("status", undefined, signal);
  const store = res.headers.get("X-Backup-Store");
  if (res.status === 503 && isBackupStore(store))
    return { phase: "unavailable", store };
  if (res.status === 404 || res.status === 503) return "unavailable";
  if (res.status === 403) return "restricted";
  if (!res.ok) throw new Error("Couldn’t read backup status.");
  return res.json() as Promise<BackupStatus>;
}

/** Read only the file's format marker, so the form asks for the credential that file needs. */
export async function readBackupFormat(file: Blob) {
  const head = await file.slice(0, backupMagicBytes).arrayBuffer();
  return backupFileFormat(new Uint8Array(head));
}

/** Generate a full-strength key locally. The operator can also enter a separately generated key. */
export function generateRecoveryKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
