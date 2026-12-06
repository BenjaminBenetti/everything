import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  reservationInventory,
  type AppClientReservation,
  type ReservationInventory,
} from "../adapter/app-client-reservations.js";
import {
  planScopedClients,
  RealmOwner,
  realmKey,
  type PlannedRemoval,
  type RealmPeer,
  type ScopedClient,
} from "../adapter/realm-owner.js";

const appA = "11111111-1111-4111-8111-111111111111";
const appB = "22222222-2222-4222-8222-222222222222";
const idA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const idB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const lookalike = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const portableKey = randomBytes(32).toString("base64url");
const localKey = randomBytes(32).toString("base64");

/** A scoped client as the provider reports it. */
const client = (
  id: string,
  app: string,
  shape: ScopedClient["shape"] = "linked",
  owner = "owner",
): ScopedClient => ({ id, app, owner, shape });

/** A reservation as the artifact service records it. */
const reservation = (
  keycloakId: string | null,
  appId: string,
  state: AppClientReservation["state"],
  ownerId = "owner",
): AppClientReservation => ({ keycloakId, appId, ownerId, state });

const adopted = (
  ...reservations: AppClientReservation[]
): ReservationInventory => ({ adopted: true, reservations });

/** The refusal's message, or "accepted". */
function outcome(work: () => unknown): string {
  try {
    work();
    return "accepted";
  } catch (error) {
    return (error as Error).message;
  }
}

test("each scoped client must be exactly the installation's own reservation, in a state that can have it", () => {
  const accepted: [string, ScopedClient[], ReservationInventory][] = [
    [
      "no scoped clients before adoption",
      [],
      { adopted: false, reservations: [] },
    ],
    [
      "pending, stopped after creation",
      [client(idA, appA, "created")],
      adopted(reservation(idA, appA, "pending")),
    ],
    [
      "pending, linked",
      [client(idA, appA)],
      adopted(reservation(idA, appA, "pending")),
    ],
    [
      "active, linked",
      [client(idA, appA)],
      adopted(reservation(idA, appA, "active")),
    ],
    [
      "revoked, awaiting cleanup",
      [client(idA, appA, "created")],
      adopted(reservation(idA, appA, "revoked")),
    ],
    [
      "deleting, awaiting cleanup",
      [client(idA, appA)],
      adopted(reservation(idA, appA, "deleting")),
    ],
    [
      "a pending reservation whose client isn't created yet",
      [],
      adopted(reservation(idA, appA, "pending")),
    ],
  ];
  for (const [label, clients, inventory] of accepted)
    assert.deepEqual(
      planScopedClients(clients, inventory),
      clients.map(({ id, app, owner }) => ({ id, app, owner })),
      label,
    );
  const refused: [string, ScopedClient[], ReservationInventory][] = [
    [
      "a scoped client before adoption",
      [client(idA, appA)],
      { adopted: false, reservations: [] },
    ],
    [
      "a lookalike no reservation names",
      [client(lookalike, appA)],
      adopted(reservation(idA, appA, "active")),
    ],
    [
      "a stale ID the app no longer reserves",
      [client(idA, appA)],
      adopted(reservation(idB, appA, "pending")),
    ],
    [
      "another app's reservation",
      [client(idA, appB)],
      adopted(reservation(idA, appA, "pending")),
    ],
    [
      "another owner",
      [client(idA, appA, "linked", "intruder")],
      adopted(reservation(idA, appA, "active")),
    ],
    [
      "an accepted client that lost its scope link",
      [client(idA, appA, "created")],
      adopted(reservation(idA, appA, "active")),
    ],
    [
      "a deletion record without an ID",
      [client(idA, appA)],
      adopted(reservation(null, appA, "deleting")),
    ],
  ];
  for (const [label, clients, inventory] of refused)
    assert.match(
      outcome(() => planScopedClients(clients, inventory)),
      /didn't reserve/,
      label,
    );
});

test("the reservation inventory is read exactly", () => {
  const good = adopted(
    reservation(idA, appA, "active"),
    reservation(null, appB, "deleting"),
  );
  assert.deepEqual(reservationInventory(good), good);
  for (const bad of [
    { adopted: false, reservations: [reservation(idA, appA, "active")] },
    { adopted: true, reservations: [reservation(null, appA, "active")] },
    {
      adopted: true,
      reservations: [
        reservation(idA, appA, "active"),
        reservation(idA, appB, "pending"),
      ],
    },
    {
      adopted: true,
      reservations: [
        reservation(idA, appA, "active"),
        reservation(idB, appA, "pending"),
      ],
    },
    {
      adopted: true,
      reservations: [{ ...reservation(idA, appA, "active"), subject: "s" }],
    },
    {
      adopted: true,
      reservations: [reservation(idA, appA, "unknown" as "active")],
    },
    { adopted: true, reservations: [], extra: 1 },
  ])
    assert.throws(() => reservationInventory(bad), /Unsupported/);
});

/** A realm peer over scoped clients the test controls, recording what it is asked. */
function realm(
  initial: ScopedClient[],
  doc: object = { format: 1, users: [{ id: "owner" }], apps: [] },
) {
  const state = {
    clients: initial,
    during: undefined as ScopedClient[] | undefined,
  };
  const calls: { verb: string; body?: unknown }[] = [];
  const failures = { replace: 0 };
  const peer = {
    snapshot: async () => {
      calls.push({ verb: "snapshot" });
      if (state.during) state.clients = state.during;
      return structuredClone(doc);
    },
    scoped: async () => {
      calls.push({ verb: "scoped" });
      return state.clients.map((c) => ({ ...c }));
    },
    call: async (verb: string, body?: unknown) => {
      calls.push({ verb, body });
      if (verb === "replace" && failures.replace-- > 0)
        throw new Error("The local identity store requires review.");
      return {};
    },
  } as unknown as RealmPeer;
  return { state, calls, failures, peer };
}

/** A job directory with empty catalogs beside the realm's, and an owner over `peer`. */
async function site(
  peer: RealmPeer,
  inventory: () => ReservationInventory,
  context: { after: (f: () => Promise<void>) => void },
) {
  const parent = await mkdtemp(join(tmpdir(), "realm-owner-reservations-"));
  context.after(() => rm(parent, { recursive: true, force: true }));
  for (const store of ["artifacts", "everything"])
    await mkdir(join(parent, store), { mode: 0o700 });
  const journal = join(parent, "journal");
  const owner = new RealmOwner(
    peer,
    journal,
    realmKey(localKey, false),
    realmKey(portableKey, true),
    { inventory: async () => inventory() },
  );
  return { parent, journal, owner, realmDir: join(parent, "realm") };
}

test("capture leaves out only reserved scoped clients, never writes their local IDs, and refuses a lookalike writing nothing", async (context) => {
  const r = realm([client(idA, appA)]);
  let inventory = adopted(reservation(idA, appA, "active"));
  const s = await site(r.peer, () => inventory, context);
  await s.owner.capture(s.realmDir);
  const sealed = await readFile(join(s.realmDir, "subjects"), "utf8");
  const archived = await realmKey(portableKey, true).open(sealed);
  assert.ok(!archived.includes(idA) && !archived.includes("scoped"));
  // A client in the generated shape that this installation never reserved.
  const other = realm([client(idA, appA), client(lookalike, appB)]);
  const t = await site(other.peer, () => inventory, context);
  await assert.rejects(t.owner.capture(t.realmDir), /didn't reserve/);
  await assert.rejects(readFile(join(t.realmDir, "subjects")), {
    code: "ENOENT",
  });
  // Or a change while the snapshot is read.
  const moving = realm([client(idA, appA)]);
  moving.state.during = [];
  const u = await site(moving.peer, () => inventory, context);
  await assert.rejects(u.owner.capture(u.realmDir), /changed during capture/);
  // Before adoption, any scoped client refuses.
  inventory = { adopted: false, reservations: [] };
  const v = await site(
    realm([client(idA, appA)]).peer,
    () => inventory,
    context,
  );
  await assert.rejects(v.owner.capture(v.realmDir), /didn't reserve/);
});

/** Stage the realm the way the coordinator lays it out, from a capture of a source realm. */
async function archive(
  context: { after: (f: () => Promise<void>) => void },
  doc?: object,
) {
  const source = await site(realm([], doc).peer, () => adopted(), context);
  await source.owner.capture(source.realmDir);
  return source.realmDir;
}

test("a restore removes exactly the scoped clients its inspection checked before the catalog swapped, and a retry repeats the same plan", async (context) => {
  const realmDir = await archive(context);
  const r = realm([client(idA, appA, "created"), client(idB, appB)]);
  let inventory = adopted(
    reservation(idA, appA, "pending"),
    reservation(idB, appB, "active"),
  );
  const s = await site(r.peer, () => inventory, context);
  const id = randomBytes(16).toString("hex");
  // Review sees the same revision as the transaction's inspection while nothing changes.
  const reviewed = (await s.owner.inspect()) as { revision: string };
  const inspected = (await s.owner.inspect(id)) as { revision: string };
  assert.equal(inspected.revision, reviewed.revision);
  // The catalog now stages and replaces the reservations; the plan was kept from before.
  inventory = adopted(reservation(randomUUID(), appA, "pending"));
  await s.owner.stage(realmDir, { id });
  r.failures.replace = 1;
  await assert.rejects(s.owner.resolve(id, true));
  await s.owner.resolve(id, true);
  const replaces = r.calls.filter((c) => c.verb === "replace");
  assert.equal(replaces.length, 2);
  for (const call of replaces)
    assert.deepEqual((call.body as { remove: unknown }).remove, [
      { id: idA, app: appA, owner: "owner" },
      { id: idB, app: appB, owner: "owner" },
    ]);
  assert.deepEqual(replaces[0]!.body, replaces[1]!.body);
  // Resolved: the decision is gone, and resolving again does nothing.
  await s.owner.resolve(id, true);
  assert.equal(r.calls.filter((c) => c.verb === "replace").length, 2);
});

test("a stage refuses without its own inspection or once the realm's scoped clients changed, and review refuses a lookalike", async (context) => {
  const realmDir = await archive(context);
  const r = realm([client(idA, appA)]);
  const inventory = adopted(reservation(idA, appA, "active"));
  const s = await site(r.peer, () => inventory, context);
  const id = randomBytes(16).toString("hex");
  await assert.rejects(s.owner.stage(realmDir, { id }), { code: "ENOENT" });
  await s.owner.inspect(randomBytes(16).toString("hex"));
  await assert.rejects(s.owner.stage(realmDir, { id }), /not inspected/);
  await s.owner.inspect(id);
  r.state.clients = [client(idA, appA), client(lookalike, appB)];
  await assert.rejects(
    s.owner.stage(realmDir, { id }),
    /changed after inspection/,
  );
  await assert.rejects(
    s.owner.stage(realmDir, { validate: true }),
    /didn't reserve/,
  );
  await assert.rejects(s.owner.inspect(id), /didn't reserve/);
  assert.equal(r.calls.filter((c) => c.verb === "replace").length, 0);
});

test("a decision staged before plans were recorded replaces with an empty plan, so it removes no scoped client", async (context) => {
  const r = realm([]);
  const s = await site(r.peer, () => adopted(), context);
  const id = randomBytes(16).toString("hex");
  await mkdir(s.journal, { recursive: true, mode: 0o700 });
  const doc = { format: 1, users: [{ id: "owner" }], apps: [] };
  await writeFile(
    join(s.journal, id),
    await realmKey(localKey, false).seal(JSON.stringify(doc)),
    { mode: 0o600 },
  );
  await s.owner.resolve(id, true);
  assert.deepEqual(r.calls.at(-1), { verb: "replace", body: doc });
});

const limit = 4 << 20;
/** One user's realm, padded so the replace that removes `plan` is exactly `size` bytes. */
function padded(plan: readonly PlannedRemoval[], size: number) {
  const realm = (pad: string) => ({
    format: 1,
    users: [{ id: "owner", pad }],
    apps: [],
  });
  const wire = (doc: object) =>
    Buffer.byteLength(
      JSON.stringify(plan.length ? { ...doc, remove: plan } : doc),
    );
  return realm("x".repeat(size - wire(realm(""))));
}

test("a realm that fits alone but not with the app clients its restore removes refuses at review and staging, before the vote; one at the limit commits", async (context) => {
  const clients = [client(idA, appA, "created"), client(idB, appB)];
  const inventory = adopted(
    reservation(idA, appA, "pending"),
    reservation(idB, appB, "active"),
  );
  const plan = clients.map(({ id, app, owner }) => ({ id, app, owner }));
  // One byte over the provider's limit with the plan, though well under it alone.
  const over = padded(plan, limit + 1);
  assert.ok(Buffer.byteLength(JSON.stringify(over)) < limit);
  const overDir = await archive(context, over);
  const r = realm(clients);
  const s = await site(r.peer, () => inventory, context);
  await assert.rejects(
    s.owner.stage(overDir, { validate: true }),
    /exceed the 4 MiB limit/,
  );
  const refused = randomBytes(16).toString("hex");
  await s.owner.inspect(refused);
  await assert.rejects(
    s.owner.stage(overDir, { id: refused }),
    /exceed the 4 MiB limit/,
  );
  // No decision was saved, so there is nothing to vote for or commit.
  assert.deepEqual(await readdir(s.journal), ["preflight"]);
  await s.owner.resolve(refused, true);
  assert.equal(r.calls.filter((c) => c.verb === "replace").length, 0);
  // Without scoped clients to remove, the same realm restores: the replace sends it alone.
  const empty = realm([]);
  const e = await site(empty.peer, () => adopted(), context);
  await e.owner.stage(overDir, { validate: true });
  const alone = randomBytes(16).toString("hex");
  await e.owner.inspect(alone);
  await e.owner.stage(overDir, { id: alone });
  await e.owner.resolve(alone, true);
  assert.deepEqual(empty.calls.at(-1)!.body, over);
  // Exactly at the limit: reviewed, staged, reread from the journal, and committed as that request.
  const atDir = await archive(context, padded(plan, limit));
  await s.owner.stage(atDir, { validate: true });
  const id = randomBytes(16).toString("hex");
  await s.owner.inspect(id);
  await s.owner.stage(atDir, { id });
  assert.ok((await stat(join(s.journal, id))).size <= 6 << 20);
  await s.owner.resolve(id, true);
  const sent = r.calls.filter((c) => c.verb === "replace");
  assert.equal(sent.length, 1);
  assert.equal(Buffer.byteLength(JSON.stringify(sent[0]!.body)), limit);
  assert.deepEqual((sent[0]!.body as { remove: unknown }).remove, plan);
});
