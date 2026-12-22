import assert from "node:assert/strict";
import { test } from "node:test";
import { ProvisionedArtifactCapabilities } from "../service/artifact-capabilities.js";
import { EverythingApiCapability } from "../service/everything-api-capability.js";

test("capabilities inject exactly the requested app credentials, detect changes, and revoke on removal", async () => {
  const calls: string[] = [];
  let clientSecret = "app-secret-1";
  let written: Readonly<Record<string, string>> = {};
  const unused = async (): Promise<never> =>
    assert.fail("an app with a mapped client never uses scoped clients");
  const capability = new EverythingApiCapability(
    {
      matchesMapped: unused,
      /** Bind the provisioned client to the app's immutable ID and owner. */
      repairMapped: async (app, owner) => {
        assert.deepEqual([app, owner], ["app", "owner"]);
        calls.push("ensure-client");
        return { clientId: "app-client", clientSecret };
      },
      removeMapped: async (app) => {
        assert.equal(app, "app");
        calls.push("remove-client");
      },
      requireAppApiScope: unused,
      provisionScoped: unused,
      removeScoped: unused,
    },
    {
      find: unused,
      reserve: unused,
      renew: unused,
      pin: unused,
      activate: unused,
      revoke: unused,
      markDeleting: unused,
      discard: unused,
    },
    // An installation that hasn't adopted scoped clients: mapped clients never wait for anything.
    { activated: async () => false, requireIssuance: unused },
    {
      apiUrl: "http://everything:8080",
      tokenUrl: "http://keycloak:8080/token",
    },
    // Mapped clients never hold the scoped client fence.
    { run: unused },
  );
  const capabilities = new ProvisionedArtifactCapabilities([capability], {
    /** Store only the expected capability's credentials. */
    write: async (app, name, values) => {
      assert.deepEqual([app, name], ["app", "everything-api"]);
      calls.push("write-secret");
      written = values;
      return "app-api-secret";
    },
    remove: async () => {
      calls.push("remove-secret");
    },
  });
  const owner = { id: "app", ownerId: "owner" };
  const disabled = await capabilities.reconcile(owner, []);
  assert.deepEqual(disabled, { secretNames: [], fingerprint: null });
  assert.deepEqual(calls.splice(0), ["remove-client", "remove-secret"]);
  const enabled = await capabilities.reconcile(owner, ["everything-api"]);
  assert.deepEqual(written, {
    EVERYTHING_API_URL: "http://everything:8080",
    EVERYTHING_TOKEN_URL: "http://keycloak:8080/token",
    EVERYTHING_CLIENT_ID: "app-client",
    EVERYTHING_CLIENT_SECRET: "app-secret-1",
  });
  assert.deepEqual(enabled.secretNames, ["app-api-secret"]);
  assert.doesNotMatch(JSON.stringify(enabled), /app-secret-1/);
  assert.deepEqual(
    await capabilities.reconcile(owner, [
      "everything-api",
      "teammate-thread-reset",
    ]),
    enabled,
  );
  // Thread resets add no Secret. Other capabilities still require their own providers.
  const before = calls.length;
  await assert.rejects(
    capabilities.reconcile(owner, ["teammate-thread-reset"]),
    /everything-api/,
  );
  await assert.rejects(
    capabilities.reconcile(owner, [
      "everything-api",
      "api-key",
      "teammate-thread-reset",
    ]),
    /Unsupported app capability/,
  );
  await assert.rejects(
    capabilities.reconcile(owner, ["everything-api", "everything-api"]),
    /only once/,
  );
  assert.equal(calls.length, before);
  clientSecret = "app-secret-2";
  assert.notEqual(
    (await capabilities.reconcile(owner, ["everything-api"])).fingerprint,
    enabled.fingerprint,
  );
  await capabilities.remove(owner);
  assert.deepEqual(calls.slice(-2), ["remove-client", "remove-secret"]);
});

test("failed external revocation keeps credentials available for retry", async () => {
  const capabilities = new ProvisionedArtifactCapabilities(
    [
      {
        name: "everything-api",
        ensure: async () => ({}),
        remove: async () => {
          throw new Error("unavailable");
        },
      },
    ],
    {
      write: async () => "secret",
      remove: async () => assert.fail("must retain the Secret"),
    },
  );
  await assert.rejects(
    capabilities.reconcile({ id: "app", ownerId: "owner" }, []),
    /unavailable/,
  );
  await assert.rejects(
    capabilities.remove({ id: "app", ownerId: "owner" }),
    /unavailable/,
  );
});
