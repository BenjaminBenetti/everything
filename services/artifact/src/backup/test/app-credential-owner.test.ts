import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeRecord } from "@everything/persistence/backup-records";
import {
  AppCredentialOwner,
  portableAppCipher,
} from "../adapter/app-credential-owner.js";
import { location, type SecretBinding } from "../model/secret-address.js";
import {
  newAppApiKey,
  appApiKeyHash,
} from "../../capability/model/app-api-key.js";
import { HashedAppApiKeyStore } from "../../capability/service/hashed-app-api-key-store.js";
import { MemoryAppApiKeyRecords } from "../../capability/test/api-key-fixture.js";
import { KubernetesCapabilitySecrets } from "../../capability/adapter/kubernetes-capability-secrets.js";
import { KubernetesCredentialSecrets } from "../../credential/adapter/kubernetes-credential-secrets.js";
import { projectionSecrets } from "../adapter/secret-inventory.js";
import type { KubernetesClients } from "../../cluster/factory/kubernetes-client.js";

import { secretSite as site } from "./secret-api-fixture.js";
test("app-owned webhook/versions restore offline through the production Secret controller", async () => {
  const work = await mkdtemp(join(tmpdir(), "evb-cap-"));
  const app = randomUUID(),
    owner = randomUUID(),
    credential = randomUUID(),
    identity = randomUUID(),
    webhook = newAppApiKey();
  const recovery = portableAppCipher(randomBytes(32).toString("base64url"))!;
  const tables = join(work, "artifacts"),
    dir = join(work, "credentials"),
    tx = randomBytes(16).toString("hex");
  await mkdir(tables);
  async function rows(table: string, ...values: unknown[]) {
    const f = await open(join(tables, table + ".rows"), "wx", 0o600);
    try {
      for (const v of values) await writeRecord(f, JSON.stringify(v));
    } finally {
      await f.close();
    }
  }
  await rows("artifacts", { id: app, kind: "dynamic", owner_id: owner });
  await rows("app_api_keys", {
    artifact_id: app,
    owner_id: owner,
    key_hash: appApiKeyHash(webhook),
  });
  await rows("credential_records", {
    id: credential,
    version: 2,
    value_id: identity,
    revoked_at: null,
  });
  await rows(
    "app_credential_bindings",
    ...[1, 2].map((version) => ({
      artifact_id: app,
      credential_id: credential,
      owner_id: owner,
      version,
      value_id: version === 1 ? null : identity,
    })),
  );
  const bindings = await projectionSecrets(tables);
  const fixture = (b: SecretBinding) =>
    b.address.kind === "webhook"
      ? webhook
      : "synthetic-version-" + b.address.version;
  const journal = join(work, "journal");
  try {
    for (const name of ["same-apps", "different-apps"]) {
      const s = await site(name);
      let local = new Map<string, SecretBinding>();
      const adapter = () =>
        new AppCredentialOwner(
          s.peer,
          async () => local,
          journal,
          s.cipher,
          recovery,
        );
      try {
        await s.peer.probe();
        if (name === "same-apps") {
          for (const b of bindings.values())
            await s.native.replace(b.address, null, {
              value: fixture(b),
              valueId: b.valueId ?? null,
            });
          local = bindings;
          await adapter().capture(dir);
          const file = await readFile(join(dir, "values"));
          assert.ok(!file.includes(webhook));
          assert.ok(!file.includes("synthetic-version"));
          const b = [...bindings.values()].find(
            (x) => x.address.kind === "grant" && x.address.version === 2,
          )!;
          const current = await s.native.read(b.address);
          await s.native.replace(b.address, current, {
            value: "later",
            valueId: b.valueId!,
          });
        }
        const before = await adapter().inspect();
        await adapter().stage(dir, { validate: true });
        await adapter().stage(dir, { id: tx });
        await adapter().resolve(tx, false);
        assert.deepEqual(await adapter().inspect(), before);
        await adapter().stage(dir, { id: tx });
        s.failNextCreate();
        await assert.rejects(adapter().resolve(tx, true));
        await adapter().resolve(tx, true);
        await adapter().resolve(tx, true);
        const rec = new MemoryAppApiKeyRecords(),
          scope = { artifactId: app, ownerId: owner };
        await rec.replace(scope, appApiKeyHash(webhook));
        const store = new HashedAppApiKeyStore(
          rec,
          new KubernetesCapabilitySecrets(
            { core: s.core, objects: {} as KubernetesClients["objects"] },
            name,
          ),
        );
        assert.equal(await store.current(scope), webhook);
        assert.equal(await store.verifies(scope, webhook), true);
        const granted = new KubernetesCredentialSecrets({ core: s.core }, name);
        for (const b of bindings.values())
          if (b.address.kind === "grant")
            assert.equal(
              await granted.read(location(b.address).name),
              fixture(b),
            );
        const b = [...bindings.values()][0]!;
        s.objects.get(location(b.address).name)!.metadata!.labels![
          "app.kubernetes.io/managed-by"
        ] = "different-owner";
        await assert.rejects(s.peer.read(b.address));
      } finally {
        await s.close();
      }
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
