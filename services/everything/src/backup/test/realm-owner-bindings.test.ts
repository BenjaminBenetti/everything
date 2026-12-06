import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeRecord } from "@everything/persistence/backup-records";
import {
  RealmOwner,
  realmKey,
  type RealmPeer,
} from "../adapter/realm-owner.js";

const legacyApp = "11111111-1111-4111-8111-111111111111";
const scopedApp = "22222222-2222-4222-8222-222222222222";
const otherApp = "33333333-3333-4333-8333-333333333333";
const portableKey = randomBytes(32).toString("base64url");
const localKey = randomBytes(32).toString("base64");

/** An app as `artifacts.rows` saves it, reduced to the fields the check reads plus a few more. */
interface App {
  id: string;
  kind?: string;
  owner?: string;
  live?: number | null;
  running?: boolean;
}

/** A job projection: the realm's identities and the artifact catalog's saved rows. */
interface Projection {
  users?: string[];
  mapped?: { id: string; owner: string }[];
  apps?: App[];
  /** Each app's releases and whether they enable the Everything API. */
  releases?: { app: string; release: number; everythingApi: boolean }[];
  /** Binding rows; undefined writes no bindings file at all, as an older archive has none. */
  bindings?: { app: string; owner?: string; state: string }[];
}

/** Write one store's rows in the catalog's record format. */
async function rows(path: string, values: unknown[]): Promise<void> {
  const file = await open(path, "wx", 0o600);
  try {
    for (const value of values) await writeRecord(file, JSON.stringify(value));
  } finally {
    await file.close();
  }
}

/**
 * Lay out a job's projection on disk as the coordinator stages it, and preview the realm's restore
 * through RealmOwner, with a peer that records whether Keycloak was asked to check anything.
 */
async function preview(projection: Projection) {
  const parent = await mkdtemp(join(tmpdir(), "realm-owner-bindings-"));
  try {
    const realm = join(parent, "realm");
    const artifacts = join(parent, "artifacts");
    const everything = join(parent, "everything");
    for (const dir of [realm, artifacts, everything])
      await mkdir(dir, { mode: 0o700 });
    const doc = {
      format: 1 as const,
      users: (projection.users ?? ["owner", "other"]).map((id) => ({ id })),
      apps: projection.mapped ?? [],
    };
    const portable = realmKey(portableKey, true);
    await writeFile(
      join(realm, "subjects"),
      await portable.seal(JSON.stringify(doc)),
      { mode: 0o600 },
    );
    await rows(join(everything, "agents.rows"), [
      { id: "agent", owner_id: "owner" },
    ]);
    await rows(
      join(artifacts, "artifacts.rows"),
      (projection.apps ?? []).map((app) => ({
        id: app.id,
        owner_id: app.owner ?? "owner",
        kind: app.kind ?? "dynamic",
        live_deployment: app.live === undefined ? 1 : app.live,
        running: app.running ?? true,
        slug: app.id.slice(0, 8),
      })),
    );
    await rows(
      join(artifacts, "artifact_deployments.rows"),
      (projection.releases ?? []).map((release) => ({
        id: `${release.app}-${release.release}`,
        owner_id: "owner",
        artifact_id: release.app,
        release: release.release,
        capabilities: release.everythingApi ? ["everything-api"] : [],
      })),
    );
    if (projection.bindings)
      await rows(
        join(artifacts, "app_api_client_bindings.rows"),
        projection.bindings.map((binding, index) => ({
          id: `0000000${index}-0000-4000-8000-000000000000`,
          owner_id: binding.owner ?? "owner",
          created_at: "2026-12-06T00:00:00.000Z",
          artifact_id: binding.app,
          client_id: `everything-app-${binding.app}`,
          // A backup carries intent only: never a Keycloak ID or subject for a deletion record.
          keycloak_id:
            binding.state === "deleting"
              ? null
              : "44444444-4444-4444-8444-444444444444",
          subject: null,
          generation: 1,
          state: binding.state,
        })),
      );
    const checked: unknown[] = [];
    const peer = {
      // No scoped client in this realm, so there is nothing to check against reservations.
      scoped: async () => [],
      call: async (verb: string, body: unknown) => {
        assert.equal(verb, "check");
        checked.push(body);
        return {};
      },
    } as unknown as RealmPeer;
    const owner = new RealmOwner(
      peer,
      join(parent, "journal"),
      realmKey(localKey, false),
      portable,
    );
    const outcome = await owner
      .stage(realm, { validate: true })
      .then(() => undefined)
      .catch((error: Error) => error.message);
    return { outcome, checked: checked.length };
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}

/** A mapped app, its live release granting the Everything API. */
const legacy: Projection = {
  mapped: [{ id: legacyApp, owner: "owner" }],
  apps: [{ id: legacyApp }],
  releases: [{ app: legacyApp, release: 1, everythingApi: true }],
};

/** A scoped app whose second, live release grants the API; its first didn't. */
const scoped: Projection = {
  apps: [{ id: scopedApp, live: 2 }],
  releases: [
    { app: scopedApp, release: 1, everythingApi: false },
    { app: scopedApp, release: 2, everythingApi: true },
  ],
  bindings: [{ app: scopedApp, state: "pending" }],
};

test("consistent realms and catalogs preview, and only then is Keycloak asked to check them", async () => {
  const accepted: [string, Projection][] = [
    ["mapped app only, from an archive without bindings", legacy],
    [
      "mapped app only, with an empty bindings file",
      { ...legacy, bindings: [] },
    ],
    ["a scoped app whose live release grants the API", scoped],
    [
      "a stopped scoped app keeps its intended grant",
      { ...scoped, apps: [{ id: scopedApp, live: 2, running: false }] },
    ],
    [
      "mapped and scoped apps together",
      {
        mapped: legacy.mapped!,
        apps: [...legacy.apps!, ...scoped.apps!],
        releases: [...legacy.releases!, ...scoped.releases!],
        bindings: scoped.bindings!,
      },
    ],
    [
      "a deletion record beside the mapped client it still has to remove",
      { ...legacy, bindings: [{ app: legacyApp, state: "deleting" }] },
    ],
    [
      "a deletion record for an app never deployed",
      {
        apps: [{ id: otherApp, live: null }],
        bindings: [{ app: otherApp, state: "deleting" }],
      },
    ],
    [
      "a deletion record for an app whose release no longer grants the API",
      {
        apps: [{ id: otherApp, live: 1 }],
        releases: [{ app: otherApp, release: 1, everythingApi: false }],
        bindings: [{ app: otherApp, state: "deleting" }],
      },
    ],
  ];
  for (const [label, projection] of accepted)
    assert.deepEqual(
      await preview(projection),
      { outcome: undefined, checked: 1 },
      label,
    );
});

test("inconsistent bindings are refused in preview, before Keycloak is asked anything", async () => {
  const refused: [string, Projection, RegExp][] = [
    [
      "a binding for an app the catalog doesn't have",
      { ...scoped, bindings: [{ app: otherApp, state: "pending" }] },
      /App client ownership differs from the app catalog/,
    ],
    [
      "a deletion record for an app the catalog doesn't have",
      { ...scoped, bindings: [{ app: otherApp, state: "deleting" }] },
      /App client ownership differs from the app catalog/,
    ],
    [
      "a binding for a static app",
      { ...scoped, apps: [{ id: scopedApp, live: 2, kind: "static" }] },
      /App client ownership differs from the app catalog/,
    ],
    [
      "a binding for another owner's app",
      {
        ...scoped,
        bindings: [{ app: scopedApp, state: "pending", owner: "other" }],
      },
      /App client ownership differs from the app catalog/,
    ],
    [
      "a binding whose owner has no realm subject",
      {
        ...scoped,
        users: ["owner"],
        bindings: [{ app: scopedApp, state: "pending", owner: "ghost" }],
      },
      /A saved owner has no portable realm subject/,
    ],
    [
      "a pending binding for an app that also has a mapped client",
      {
        ...scoped,
        mapped: [{ id: scopedApp, owner: "owner" }],
      },
      /An app has both a mapped and a scoped app client/,
    ],
    [
      "a pending binding whose app's live release doesn't grant the API",
      {
        ...scoped,
        releases: [
          { app: scopedApp, release: 1, everythingApi: true },
          { app: scopedApp, release: 2, everythingApi: false },
        ],
      },
      /A scoped app client outlived its Everything API grant/,
    ],
    [
      "a pending binding whose live release isn't saved",
      {
        ...scoped,
        releases: [{ app: scopedApp, release: 1, everythingApi: true }],
      },
      /A scoped app client outlived its Everything API grant/,
    ],
    [
      "a pending binding for an app never deployed",
      { ...scoped, apps: [{ id: scopedApp, live: null }] },
      /A scoped app client outlived its Everything API grant/,
    ],
    [
      "an active binding, which a backup never carries",
      { ...scoped, bindings: [{ app: scopedApp, state: "active" }] },
      /Unsupported app client binding/,
    ],
    [
      "a revoked binding, which a backup never carries",
      { ...scoped, bindings: [{ app: scopedApp, state: "revoked" }] },
      /Unsupported app client binding/,
    ],
    [
      "an unknown state",
      { ...scoped, bindings: [{ app: scopedApp, state: "adopted" }] },
      /Unsupported app client binding/,
    ],
    [
      "a mapped client the catalog doesn't know, as before",
      { ...scoped, mapped: [{ id: otherApp, owner: "owner" }] },
      /Unbound identity-provider app client/,
    ],
    [
      "a mapped client of another owner's app, as before",
      { ...legacy, mapped: [{ id: legacyApp, owner: "other" }] },
      /App client ownership differs from the app catalog/,
    ],
  ];
  for (const [label, projection, reason] of refused) {
    const { outcome, checked } = await preview(projection);
    assert.match(outcome ?? "accepted", reason, label);
    assert.equal(checked, 0, label);
  }
});
