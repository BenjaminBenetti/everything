import assert from "node:assert/strict";
import test from "node:test";
import { SessionCipher } from "@everything/security/session-cipher";
import { transferProvider } from "../adapter/portable-credentials.js";

/** The installation's and the archive's ciphers, with distinct keys. */
const installation = new SessionCipher(Buffer.alloc(32, 1).toString("base64"));
const archive = new SessionCipher(Buffer.alloc(32, 2).toString("base64"));

/** A configured connection row holding `value`, sealed by the installation. */
async function row(provider: string, value: unknown) {
  return {
    owner_id: "fixture-owner",
    provider,
    configured: true,
    encrypted_credential: await installation.seal(
      JSON.stringify({ ownerId: "fixture-owner", provider, value }),
    ),
    encrypted_pending: null,
    verified_at: "2026-12-01T00:00:00Z" as string | null,
    last_checked_at: "2026-12-01T00:00:00Z" as string | null,
  };
}

test("every API-key provider's key travels re-sealed for the archive and must be checked again", async () => {
  for (const provider of ["anthropic", "xai", "openai-compatible"]) {
    const moved = await transferProvider(
      await row(provider, { apiKey: `${provider}-key` }),
      installation,
      archive,
    );
    assert.deepEqual(
      JSON.parse(await archive.open(moved.encrypted_credential)),
      {
        ownerId: "fixture-owner",
        provider,
        value: { apiKey: `${provider}-key` },
      },
    );
    await assert.rejects(installation.open(moved.encrypted_credential));
    assert.equal(moved.configured, true);
    assert.equal(moved.verified_at, null);
    assert.equal(moved.last_checked_at, null);
  }
});

test("plan sign-ins travel as disconnected records without their tokens", async () => {
  for (const provider of ["chatgpt", "grok"]) {
    const signedIn = {
      ...(await row(provider, {
        accessToken: `${provider}-access`,
        refreshToken: `${provider}-refresh`,
      })),
      encrypted_pending: "sealed-attempt",
      account: "person@example.test",
    };
    const moved = await transferProvider(signedIn, installation, archive);
    assert.deepEqual(
      JSON.parse(await archive.open(moved.encrypted_credential)),
      {
        ownerId: "fixture-owner",
        provider,
        value: {},
      },
    );
    assert.equal(moved.configured, false);
    assert.equal(moved.account, null);
    assert.equal(moved.encrypted_pending, null);
  }
});

test("unknown providers and credentials bound to another provider are refused", async () => {
  await assert.rejects(
    transferProvider(
      await row("grok-api", { apiKey: "key" }),
      installation,
      archive,
    ),
    /Unsupported provider connection/,
  );
  const swapped = {
    ...(await row("xai", { apiKey: "key" })),
    provider: "anthropic",
  };
  await assert.rejects(
    transferProvider(swapped, installation, archive),
    /does not match its saved record/,
  );
});
