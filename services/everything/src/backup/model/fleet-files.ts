import type { BackupTotals } from "@everything/settings-contracts/backup";

/** Only coordinator transaction identifiers are accepted over the private socket. */
export function checkFleetTransaction(id: unknown): asserts id is string {
  if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id))
    throw new Error("Invalid Fleet transaction.");
}

// ===========================================
// Installation-only Fleet paths
// ===========================================

/** Whole local stores in the pinned daemon's home. Keep their contents out of the transfer. */
const localRoots = new Set([
  "bin",
  "kube",
  "sync",
  "workspaces",
  "ssh-agent",
  "server.version",
  "mcp.port",
  "ssh.port",
]);

/** Common login stores within otherwise opaque subdirectories. */
const privateNames = new Set([
  ".aws",
  ".kube",
  ".docker",
  ".ssh",
  ".codex",
  ".claude",
  ".netrc",
  ".git-credentials",
  "credentials.json",
  "auth.json",
  ".env",
  "token",
  "access_token",
  "access-token",
]);

/** Exclude temporary copies of Fleet's secrets and machine identity as well as the final names. */
const privateFile =
  /^\.?(?:mcp\.(?:token|env)|armada\.json|gateway_session\.json|kube_clusters\.json|kubeconfig|incarnation\.json|daemon_id)(?:$|[.-])/;

/** Decide without reading the file. Capture skips local content and import refuses it. */
export function localFleetPath(parent: string, name: string): boolean {
  const lower = name.toLowerCase();
  return (
    (!parent && localRoots.has(lower)) ||
    (parent === "automation" && lower === "watch.json") ||
    privateNames.has(lower) ||
    (lower === "gh" && /(^|\/)\.config$/i.test(parent)) ||
    privateFile.test(lower) ||
    lower.startsWith("config.json.unreadable-") ||
    /^\.?(?:backups?|logs|caches?)$/.test(lower) ||
    /\.(?:token|sock|socket|pid|lock|log(?:[.-].*)?)$/.test(lower)
  );
}

// ===========================================
// File inventory
// ===========================================

/** The existing archive bounds also apply while streaming between the two private owners. */
export class FleetInventory {
  readonly totals: BackupTotals = { files: 0, directories: 2, bytes: 0 };
  private metadata = 0;

  /** Validate and charge names before buffering them for sorting, even in a deep traversal. */
  path(parent: string, name: string) {
    const path = parent ? parent + "/" + name : name;
    const length = Buffer.byteLength("fleet-definitions/.fleet/" + path);
    this.metadata += length + 64;
    if (
      !name ||
      name === "." ||
      name === ".." ||
      /[/\\\0\r\n]/.test(name) ||
      Buffer.byteLength(name) > 255 ||
      length > 4096 ||
      path.split("/").length > 63 ||
      this.metadata > 32 << 20 ||
      localFleetPath(parent, name)
    )
      throw new Error("Unsupported Fleet file.");
    return path;
  }

  /** Bound the total contents before reading or creating an entry. */
  add(size: number) {
    if (
      this.totals.files + this.totals.directories >= 500_000 ||
      !Number.isSafeInteger(size) ||
      size < -1 ||
      size > 128 * 1024 ** 3 - this.totals.bytes
    )
      throw new Error("Unsupported Fleet file.");
    if (size === -1) this.totals.directories++;
    else {
      this.totals.files++;
      this.totals.bytes += size;
    }
  }
}
