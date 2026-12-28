import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReadbackSetting } from "@everything/conversation-contracts/readback";
import {
  listeningFingerprint,
  listeningKey,
  ListeningPreferences,
} from "../adapter/listening-preferences.js";
import { listeningConfiguration } from "../model/listening-configuration.js";

const direct = { agentId: "shared" };
const room = { channelId: "shared", revision: "room-1", memberIds: ["a", "b"] };
const owner = "owner:one";
const key = listeningKey(owner, room);
const voice: ReadbackSetting = {
  agentId: "a",
  voiceId: "private-id",
  voiceName: "Private name",
  provider: "grok",
  revision: "voice-1",
  rewriteActions: true,
};

/** A fresh adapter over the same store represents a full page reload. */
function fixture() {
  const values = new Map<string, string>();
  const storage = () => ({
    getItem: (id: string) => values.get(id) ?? null,
    setItem: (id: string, value: string) => values.set(id, value),
    removeItem: (id: string) => values.delete(id),
  });
  return { values, storage };
}

test("only this owner, chat kind, ID and confirmed configuration can restore listening", async () => {
  const { storage, values } = fixture();
  const preferences = new ListeningPreferences(storage);
  assert.equal(preferences.read(key), null);
  const token = await listeningFingerprint(key, "private configuration");
  assert.ok(token);
  preferences.write(key, token);
  assert.deepEqual(
    [...values.keys()],
    ['everything-readback-listening:["owner:one","channel","shared"]'],
  );
  assert.match(values.get(key)!, /^v1:[0-9a-f]{64}$/);
  const next = new ListeningPreferences(storage);
  assert.equal(next.read(key), token);
  for (const other of [
    listeningKey("other", room),
    listeningKey(owner, direct),
    listeningKey(owner, { ...room, channelId: "other" }),
  ]) {
    assert.equal(next.read(other), null);
    assert.notEqual(
      await listeningFingerprint(other, "private configuration"),
      token,
    );
  }
  next.write(key, null);
  assert.equal(new ListeningPreferences(storage).read(key), null);
  assert.equal(values.size, 0);
  for (const malformed of [
    "",
    "true",
    "1",
    "{}",
    token + "x",
    token.slice(1),
  ]) {
    values.set(key, malformed);
    assert.equal(preferences.read(key), null);
  }
});

test("changing providers, voices, opt-ins or the roster invalidates the comparison, including silent members", () => {
  const configuration = (
    scope = room,
    settings = [voice],
    account = "plan",
    model = "first",
  ) =>
    listeningConfiguration(
      scope,
      new Map(settings.map((item) => [item.agentId, item])),
      new Map([["grok", { account }]]),
      new Map([
        ["a", { inference: { provider: "anthropic", model, effort: "off" } }],
      ]),
    );
  const approved = configuration();
  assert.equal(
    configuration(room, [{ ...voice, voiceName: "Renamed" }]),
    approved,
  );
  assert.notEqual(configuration({ ...room, revision: "room-2" }), approved);
  assert.notEqual(configuration({ ...room, memberIds: ["a"] }), approved);
  assert.notEqual(configuration(room, [voice], "other"), approved);
  assert.notEqual(configuration(room, [voice], "plan", "second"), approved);
  assert.notEqual(
    configuration(room, [voice, { ...voice, agentId: "b" }]),
    approved,
  );
  for (const change of [
    { provider: "xai" },
    { voiceId: "replacement" },
    { revision: "voice-2" },
    { rewriteActions: false },
  ] as const)
    assert.notEqual(configuration(room, [{ ...voice, ...change }]), approved);
});

test("blocked storage keeps manual choices in memory, including an off that could not be persisted", async () => {
  const blocked = (): never => {
    throw new Error("Storage denied");
  };
  const token = await listeningFingerprint(key, "fixture");
  assert.ok(token);
  for (const storage of [
    blocked,
    () => ({ getItem: blocked, setItem: blocked, removeItem: blocked }),
    () => ({ getItem: blocked, setItem() {}, removeItem() {} }),
    () => ({ getItem: () => token, setItem: blocked, removeItem: blocked }),
  ]) {
    const preferences = new ListeningPreferences(storage);
    preferences.write(key, token);
    assert.equal(preferences.read(key), token);
    preferences.write(key, null);
    assert.equal(preferences.read(key), null);
  }
});
