import { createHash, hkdfSync } from "node:crypto";
import { constants } from "node:fs";
import { dirname, join } from "node:path";
import { mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import type { OwnerTransfer } from "@everything/persistence/backup-owner";
import { records } from "@everything/persistence/backup-records";
import { SessionCipher } from "@everything/security/session-cipher";
const maxBytes = 4 << 20;
interface Realm {
  format: 1;
  users: { id: string }[];
  apps: { id: string; owner: string }[];
}
function shape(value: unknown): asserts value is Realm {
  const doc = value as Realm;
  if (
    doc?.format !== 1 ||
    !Array.isArray(doc.users) ||
    doc.users.length > 512 ||
    !Array.isArray(doc.apps) ||
    doc.apps.length > 1024 ||
    Buffer.byteLength(JSON.stringify(doc)) > maxBytes
  )
    throw new Error("Unsupported realm inventory.");
}
export function realmKey(text: string, portable: boolean) {
  const raw = Buffer.from(text, portable ? "base64url" : "base64");
  if (
    raw.length !== 32 ||
    raw.toString(portable ? "base64url" : "base64") !== text
  )
    throw new Error("Invalid realm transfer key.");
  const key = Buffer.from(
    hkdfSync(
      "sha256",
      raw,
      Buffer.alloc(0),
      portable
        ? "Everything portable human identity v1"
        : "Everything local identity decision v1",
      32,
    ),
  );
  try {
    return new SessionCipher(key.toString("base64"));
  } finally {
    raw.fill(0);
    key.fill(0);
  }
}
/** POST only to the configured installation realm's restricted provider. No admin login,
 * token exchange, redirects or arbitrary resource selectors enter the transfer protocol. */
export class RealmPeer {
  constructor(
    private readonly endpoint: string,
    private readonly token: string,
  ) {}
  async call(verb: "snapshot" | "check" | "replace", doc?: Realm) {
    const response = await fetch(this.endpoint + "/" + verb, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(45000),
      headers: {
        authorization: "Bearer " + this.token,
        "content-type": "application/json",
      },
      ...(doc ? { body: JSON.stringify(doc) } : {}),
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error("The local identity store requires review.");
    }
    const reader = response.body.getReader(),
      parts: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > maxBytes)
          throw new Error("The realm exceeds the 4 MiB limit.");
        parts.push(part.value);
      }
    } finally {
      await reader.cancel();
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  }
  async snapshot() {
    const doc: unknown = await this.call("snapshot");
    shape(doc);
    return doc;
  }
}
/**
 * Check that the realm's identities and the saved catalogs describe the same apps and owners. A
 * mapped app client belongs to a dynamic app of the same owner. An app's scoped client binding,
 * which a backup carries only as intent, belongs to a dynamic app of the same owner, never to one
 * that also has a mapped client, and a pending one to an app whose live release enables the
 * Everything API; a deletion record only to an existing dynamic app of the same owner.
 */
async function boundOwners(dir: string, doc: Realm) {
  const users = new Set(doc.users.map((p) => p.id)),
    apps = new Map(doc.apps.map((a) => [a.id, a.owner]));
  const mapped = new Set(apps.keys());
  const catalog = new Map<
    string,
    { kind: unknown; owner: unknown; live: unknown }
  >();
  const granted = new Set<string>();
  const bindings: { artifact: unknown; owner: unknown; state: unknown }[] = [];
  const parent = dirname(dir);
  for (const store of ["everything", "artifacts"]) {
    const path = join(parent, store);
    for (const file of await readdir(path)) {
      if (!file.endsWith(".rows")) continue;
      for await (const value of records(join(path, file))) {
        const row = JSON.parse(value);
        if (row.owner_id != null && !users.has(row.owner_id))
          throw new Error("A saved owner has no portable realm subject.");
        if (store !== "artifacts") continue;
        if (file === "artifacts.rows") {
          catalog.set(row.id, {
            kind: row.kind,
            owner: row.owner_id,
            live: row.live_deployment,
          });
          if (apps.has(row.id)) {
            if (row.kind !== "dynamic" || row.owner_id !== apps.get(row.id))
              throw new Error(
                "App client ownership differs from the app catalog.",
              );
            apps.delete(row.id);
          }
        } else if (
          file === "artifact_deployments.rows" &&
          Array.isArray(row.capabilities) &&
          row.capabilities.includes("everything-api")
        )
          granted.add(`${row.artifact_id}:${row.release}`);
        else if (file === "app_api_client_bindings.rows")
          bindings.push({
            artifact: row.artifact_id,
            owner: row.owner_id,
            state: row.state,
          });
      }
    }
  }
  if (apps.size) throw new Error("Unbound identity-provider app client.");
  for (const binding of bindings) {
    const app = catalog.get(binding.artifact as string);
    if (
      !app ||
      app.kind !== "dynamic" ||
      typeof binding.owner !== "string" ||
      app.owner !== binding.owner
    )
      throw new Error("App client ownership differs from the app catalog.");
    if (binding.state === "deleting") continue;
    if (binding.state !== "pending")
      throw new Error("Unsupported app client binding.");
    if (mapped.has(binding.artifact as string))
      throw new Error("An app has both a mapped and a scoped app client.");
    if (app.live == null || !granted.has(`${binding.artifact}:${app.live}`))
      throw new Error("A scoped app client outlived its Everything API grant.");
  }
}
async function readEnvelope(path: string, cipher: SessionCipher) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = await file.stat();
    if (!st.isFile() || st.size > 6 << 20)
      throw new Error("Invalid identity projection.");
    const doc = JSON.parse(await cipher.open(await file.readFile("utf8")));
    shape(doc);
    return doc;
  } finally {
    await file.close();
  }
}
async function save(path: string, data: string) {
  const f = await open(path, "wx", 0o600);
  try {
    await f.writeFile(data);
    await f.sync();
  } finally {
    await f.close();
  }
}
async function sync(dir: string) {
  const f = await open(dir, "r");
  try {
    await f.sync();
  } finally {
    await f.close();
  }
}
/** Verifiers have separate authenticated encryption under the portable key and local decision
 * key. Target credentials and installation signing keys never enter the archive. */
export class RealmOwner implements OwnerTransfer {
  constructor(
    private readonly peer: RealmPeer,
    private readonly journal: string,
    private readonly local: SessionCipher,
    private readonly portable?: SessionCipher,
  ) {}
  async inspect() {
    const doc = await this.peer.snapshot(),
      bytes = JSON.stringify(doc);
    return {
      revision: createHash("sha256").update(bytes).digest("hex"),
      totals: {
        files: doc.users.length + doc.apps.length,
        directories: 1,
        bytes: Buffer.byteLength(bytes),
      },
    };
  }
  async capture(dir: string) {
    if (!this.portable) throw new Error("Missing recovery key.");
    const doc = await this.peer.snapshot();
    await boundOwners(dir, doc);
    await mkdir(dir, { mode: 0o700 });
    await save(
      join(dir, "subjects"),
      await this.portable.seal(JSON.stringify(doc)),
    );
  }
  async stage(dir: string, decision: { validate: true } | { id: string }) {
    if (!this.portable || (await readdir(dir)).join() !== "subjects")
      throw new Error("Invalid realm projection.");
    const doc = await readEnvelope(join(dir, "subjects"), this.portable);
    await boundOwners(dir, doc);
    await this.peer.call("check", doc);
    if ("id" in decision) {
      await mkdir(this.journal, { recursive: true, mode: 0o700 });
      const path = join(this.journal, decision.id);
      await save(path + ".tmp", await this.local.seal(JSON.stringify(doc)));
      await rename(path + ".tmp", path);
      await sync(this.journal);
    }
    return undefined;
  }
  async resolve(id: string, commit: boolean) {
    const path = join(this.journal, id);
    let doc;
    try {
      doc = await readEnvelope(path, this.local);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    if (commit) await this.peer.call("replace", doc);
    await unlink(path);
    await sync(this.journal);
  }
}
