import { createHash, hkdfSync } from "node:crypto";
import { constants } from "node:fs";
import { dirname, join } from "node:path";
import { mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import type { OwnerTransfer } from "@everything/persistence/backup-owner";
import { records } from "@everything/persistence/backup-records";
import { SessionCipher } from "@everything/security/session-cipher";
import type {
  ReservationInventory,
  ReservationSource,
} from "./app-client-reservations.js";
/** The provider's limit on a request and response body. */
const maxBytes = 4 << 20;
/** What the local journal rereads: a sealed stage decision, and a sealed inspection plan. */
const decisionBytes = 6 << 20,
  preflightBytes = 1 << 20;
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
/** A scoped app client the realm holds, with its local Keycloak ID. Never in a snapshot or archive. */
export interface ScopedClient {
  id: string;
  app: string;
  owner: string;
  shape: "created" | "linked";
}
/** A scoped app client checked against its reservation, which a replace may remove. Local only. */
export interface PlannedRemoval {
  id: string;
  app: string;
  owner: string;
}
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** The provider's scoped client inventory, checked exactly: sorted, unique, bounded. */
function scopedClients(value: unknown): ScopedClient[] {
  const doc = value as { clients?: unknown };
  if (
    typeof doc !== "object" ||
    doc === null ||
    Object.keys(doc).join() !== "clients" ||
    !Array.isArray(doc.clients) ||
    doc.clients.length > 1024
  )
    throw new Error("Unsupported realm inventory.");
  let last = "";
  for (const c of doc.clients as ScopedClient[])
    if (
      typeof c !== "object" ||
      c === null ||
      Object.keys(c).sort().join() !== "app,id,owner,shape" ||
      typeof c.id !== "string" ||
      !uuid.test(c.id) ||
      c.id <= last ||
      typeof c.app !== "string" ||
      !uuid.test(c.app) ||
      typeof c.owner !== "string" ||
      !c.owner.trim() ||
      c.owner.length > 255 ||
      (c.shape !== "created" && c.shape !== "linked")
    )
      throw new Error("Unsupported realm inventory.");
    else last = c.id;
  return doc.clients as ScopedClient[];
}
/**
 * Check every scoped client the realm holds against this installation's own reservations: one with
 * the client's Keycloak ID, for the same app and owner, in a state that can have a client in that
 * shape. A pending, revoked, or deleting reservation may have a client just created or already
 * linked; an active one only a linked client. Return the plan of what a replace may remove. Any
 * other client, such as a lookalike, a stale or untracked ID, or one under another owner, refuses,
 * so nothing is left out of a snapshot or deleted without its reservation.
 */
export function planScopedClients(
  clients: readonly ScopedClient[],
  inventory: ReservationInventory,
): PlannedRemoval[] {
  const reserved = new Map(
    inventory.reservations
      .filter((r) => r.keycloakId !== null)
      .map((r) => [r.keycloakId, r]),
  );
  return clients.map((c) => {
    const r = reserved.get(c.id);
    if (
      !inventory.adopted ||
      !r ||
      r.appId !== c.app ||
      r.ownerId !== c.owner ||
      (r.state === "active" && c.shape !== "linked")
    )
      throw new Error(
        "The identity store has an app client this installation didn't reserve.",
      );
    return { id: c.id, app: c.app, owner: c.owner };
  });
}
/** A plan as saved in the local journal, checked exactly. */
function plannedRemovals(value: unknown): PlannedRemoval[] {
  if (!Array.isArray(value) || value.length > 1024)
    throw new Error("Invalid identity projection.");
  for (const p of value as PlannedRemoval[])
    if (
      typeof p !== "object" ||
      p === null ||
      Object.keys(p).sort().join() !== "app,id,owner" ||
      !uuid.test(p.id) ||
      !uuid.test(p.app) ||
      typeof p.owner !== "string"
    )
      throw new Error("Invalid identity projection.");
  return value as PlannedRemoval[];
}
const removals = (clients: readonly ScopedClient[]): PlannedRemoval[] =>
  clients.map(({ id, app, owner }) => ({ id, app, owner }));
/**
 * The exact request a replace sends: the incoming realm and the plan of scoped clients it removes.
 * Review and staging check its size before voting, so a realm that fits alone can't pass review and
 * then fail only at the commit, which every retry would repeat.
 */
function replacement(doc: Realm, plan: readonly PlannedRemoval[]) {
  // Without a plan, the realm alone, as before plans: the provider then removes no scoped client.
  const body = plan.length ? { ...doc, remove: plan } : doc;
  if (Buffer.byteLength(JSON.stringify(body)) > maxBytes)
    throw new Error(
      "The realm and the app clients its restore removes exceed the 4 MiB limit.",
    );
  return body;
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
  async call(
    verb: "snapshot" | "scoped" | "check" | "replace",
    doc?: Realm | (Realm & { remove: readonly PlannedRemoval[] }),
  ) {
    const body = doc ? JSON.stringify(doc) : undefined;
    if (body !== undefined && Buffer.byteLength(body) > maxBytes)
      throw new Error("The realm exceeds the 4 MiB limit.");
    const response = await fetch(this.endpoint + "/" + verb, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(45000),
      headers: {
        authorization: "Bearer " + this.token,
        "content-type": "application/json",
      },
      ...(body !== undefined ? { body } : {}),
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
  /** The realm's scoped app clients with their local IDs, for checking against reservations. */
  async scoped() {
    return scopedClients(await this.call("scoped"));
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
/** A staged decision: the incoming realm and the local plan of scoped clients its replace removes. */
async function readDecision(path: string, cipher: SessionCipher) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = await file.stat();
    if (!st.isFile() || st.size > decisionBytes)
      throw new Error("Invalid identity projection.");
    const entry = JSON.parse(await cipher.open(await file.readFile("utf8")));
    // A decision staged before plans were recorded carries none: its replace removes no scoped
    // client, so it refuses while one exists.
    if (entry?.format === 1) {
      shape(entry);
      return { doc: entry as Realm, plan: [] as PlannedRemoval[] };
    }
    if (
      entry?.format !== 2 ||
      Object.keys(entry).sort().join() !== "doc,format,plan"
    )
      throw new Error("Invalid identity projection.");
    shape(entry.doc);
    return { doc: entry.doc as Realm, plan: plannedRemovals(entry.plan) };
  } finally {
    await file.close();
  }
}
/** The plan a transaction's inspection kept for its stage. */
async function readPreflight(path: string, cipher: SessionCipher) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = await file.stat();
    if (!st.isFile() || st.size > preflightBytes)
      throw new Error("Invalid identity projection.");
    const entry = JSON.parse(await cipher.open(await file.readFile("utf8")));
    if (
      typeof entry?.id !== "string" ||
      Object.keys(entry).sort().join() !== "id,plan"
    )
      throw new Error("Invalid identity projection.");
    return { id: entry.id as string, plan: plannedRemovals(entry.plan) };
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
    private readonly reservations?: ReservationSource,
  ) {}
  /** The installation's reservations; without their source, none, so any scoped client refuses. */
  private async inventory(): Promise<ReservationInventory> {
    return this.reservations
      ? this.reservations.inventory()
      : { adopted: false, reservations: [] };
  }
  /** Check the realm's scoped clients against the reservations as they are now. */
  private async plan() {
    return planScopedClients(await this.peer.scoped(), await this.inventory());
  }
  /**
   * The coordinator inspects every owner under its hold before any of them stages, so before the
   * app catalog's replacement locks its reservations. A transaction's inspection checks the
   * destination's scoped clients against them here and keeps that plan locally for its stage.
   */
  async inspect(id?: string) {
    const doc = await this.peer.snapshot(),
      bytes = JSON.stringify(doc);
    const plan = await this.plan();
    if (id !== undefined) {
      if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("Invalid activation.");
      await mkdir(this.journal, { recursive: true, mode: 0o700 });
      const path = join(this.journal, "preflight");
      await unlink(path + ".tmp").catch(() => undefined);
      const sealed = await this.local.seal(JSON.stringify({ id, plan }));
      if (Buffer.byteLength(sealed) > preflightBytes)
        throw new Error("The local identity store has too many app clients.");
      await save(path + ".tmp", sealed);
      await rename(path + ".tmp", path);
      await sync(this.journal);
    }
    return {
      revision: createHash("sha256")
        .update(bytes)
        .update("\n")
        .update(JSON.stringify(plan))
        .digest("hex"),
      totals: {
        files: doc.users.length + doc.apps.length,
        directories: 1,
        bytes: Buffer.byteLength(bytes),
      },
    };
  }
  async capture(dir: string) {
    if (!this.portable) throw new Error("Missing recovery key.");
    // Every scoped client the snapshot leaves out must be one this installation reserved, and the
    // realm's scoped clients must be the same before and after it is read.
    const before = await this.peer.scoped();
    const doc = await this.peer.snapshot();
    const after = await this.peer.scoped();
    if (JSON.stringify(before) !== JSON.stringify(after))
      throw new Error("The local identity store changed during capture.");
    planScopedClients(after, await this.inventory());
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
    if (!("id" in decision)) {
      // Review: the destination's scoped clients must all be reserved, as a replace requires, and
      // the replace that removes them must fit the provider's limit.
      replacement(doc, await this.plan());
      return undefined;
    }
    // The plan this transaction's inspection checked, before the app catalog staged; the realm's
    // scoped clients must still be exactly those.
    const preflight = await readPreflight(
      join(this.journal, "preflight"),
      this.local,
    );
    if (preflight.id !== decision.id)
      throw new Error("The local identity store was not inspected.");
    if (
      JSON.stringify(removals(await this.peer.scoped())) !==
      JSON.stringify(preflight.plan)
    )
      throw new Error("The local identity store changed after inspection.");
    // Before voting: the commit's exact request fits the provider's limit, and the decision fits
    // what the journal rereads, so neither can fail only after the commit is decided.
    replacement(doc, preflight.plan);
    const sealed = await this.local.seal(
      JSON.stringify({ format: 2, doc, plan: preflight.plan }),
    );
    if (Buffer.byteLength(sealed) > decisionBytes)
      throw new Error("Invalid identity projection.");
    await mkdir(this.journal, { recursive: true, mode: 0o700 });
    const path = join(this.journal, decision.id);
    await save(path + ".tmp", sealed);
    await rename(path + ".tmp", path);
    await sync(this.journal);
    return undefined;
  }
  async resolve(id: string, commit: boolean) {
    const path = join(this.journal, id);
    let decision;
    try {
      decision = await readDecision(path, this.local);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    // The replace removes only the planned scoped clients, so a retry repeats the same decision.
    if (commit)
      await this.peer.call("replace", replacement(decision.doc, decision.plan));
    await unlink(path);
    await sync(this.journal);
  }
}
