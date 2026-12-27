import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { listeningHeartbeatMs } from "@everything/conversation-contracts/readback";
import type { StoredReadback } from "../model/readback.js";
import { barrier } from "./listening-fixture.js";
import { ListeningService } from "../service/listening-service.js";

/** The owner can have many saved voices but listens only to a specific chat. */
function fixture(context: TestContext, count = 2) {
  const ownerId = "owner";
  const settings: StoredReadback[] = Array.from({ length: count }, () => ({
    id: randomUUID(),
    ownerId,
    revision: randomUUID(),
    createdAt: "",
    provider: "grok",
    voiceId: "fixture",
    voiceName: "Test",
    rewriteActions: false,
  }));
  const first = settings[0]!;
  const members: string[] = [...settings.map((v) => v.id), randomUUID()];
  const channel = {
    id: randomUUID(),
    name: "Test",
    revision: randomUUID(),
    ownerId,
    memberIds: members,
    createdAt: "",
    followUpLimit: 1,
  };
  const dm = { agentId: first.id, revision: first.revision };
  const group = {
    channelId: channel.id,
    revision: channel.revision,
    voices: settings.map(({ id, revision }) => ({ agentId: id, revision })),
  };
  let read: (() => Promise<void>) | undefined;
  const service = new ListeningService(
    {
      async getById(scope, id) {
        await read?.();
        return settings.find(
          (item) => item.id === id && item.ownerId === scope.ownerId,
        );
      },
      async list(scope) {
        return settings.filter((item) => item.ownerId === scope.ownerId);
      },
    },
    {
      async getById(scope, id) {
        if (channel.id === id && scope.ownerId === ownerId) return channel;
      },
    },
  );
  context.after(() => service.clear());
  return {
    service,
    ownerId,
    dm,
    group,
    channel,
    settings,
    members,
    beforeRead(value?: () => Promise<void>) {
      read = value;
    },
  };
}

test("a late reservation or renewal cannot override mute, direct reset, maintenance or a newer activation", async (context) => {
  const { service, ownerId, dm, group, beforeRead } = fixture(context);
  const { agentId } = dm;
  const changed = { code: "READBACK_CHANGED" };
  for (const end of ["mute", "reset", "maintenance", "switch"] as const) {
    const id = await service.reserve(ownerId, dm);
    await service.renew(ownerId, id);
    const blocked = barrier();
    beforeRead(() => blocked.promise);
    const pending = service.renew(ownerId, id);
    const reading = service.active(ownerId, agentId);
    const older = service.reserve(ownerId, dm);
    const next = await service.reserve(ownerId, group);
    if (end === "maintenance") service.clear();
    else if (end === "reset") service.reset(ownerId, agentId);
    else if (end === "mute") service.revoke(ownerId, id);
    else await service.renew(ownerId, next);
    beforeRead();
    blocked.resolve();
    await assert.rejects(pending, changed);
    assert.equal(await reading, false);
    if (end === "mute") {
      // A delayed initial POST can leave only an inert, expiring reservation.
      await older;
    } else await assert.rejects(older, changed);
    await assert.rejects(service.renew(ownerId, id), changed);
    service.revoke(ownerId, id);
    assert.equal(await service.active(ownerId, agentId), false);
    assert.equal(
      await service.active(ownerId, agentId, group.channelId),
      end === "switch",
    );
    service.clear();
  }
});

test("only the newest activated ID survives, including when a stale PUT finishes out of order", async (context) => {
  const { service, ownerId, dm, group, beforeRead } = fixture(context);
  const old = await service.reserve(ownerId, dm);
  const next = await service.reserve(ownerId, group);
  const blocked = barrier();
  beforeRead(() => blocked.promise);
  const activation = service.renew(ownerId, old);
  await service.renew(ownerId, next);
  blocked.resolve();
  await assert.rejects(activation, { code: "READBACK_CHANGED" });
  service.revoke(ownerId, old);
  assert.equal(
    await service.active(ownerId, dm.agentId, group.channelId),
    true,
  );
  service.revoke(ownerId, next);
  await assert.rejects(service.renew(ownerId, old), {
    code: "READBACK_CHANGED",
  });
});

test("renewal extends a live lease only, and both active and abandoned entries expire without another poll", async (context) => {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { service, ownerId, dm } = fixture(context);
  const id = await service.reserve(ownerId, dm);
  await service.renew(ownerId, id);
  const abandoned = await service.reserve(ownerId, dm);
  context.mock.timers.tick(2 * listeningHeartbeatMs);
  await service.renew(ownerId, id);
  context.mock.timers.tick(listeningHeartbeatMs);
  assert.equal(await service.active(ownerId, dm.agentId), true);
  await assert.rejects(service.renew(ownerId, abandoned), {
    code: "READBACK_CHANGED",
  });
  context.mock.timers.tick(2 * listeningHeartbeatMs);
  assert.equal(await service.active(ownerId, dm.agentId), false);
  await assert.rejects(service.renew(ownerId, id), {
    code: "READBACK_CHANGED",
  });
});

test("turns fail closed on a stale voice, edited membership, other scope or storage failure", async (context) => {
  const {
    service,
    ownerId,
    dm,
    group,
    settings,
    channel,
    members,
    beforeRead,
  } = fixture(context, 750);
  const id = await service.reserve(ownerId, group);
  await service.renew(ownerId, id);
  assert.equal(await service.active(ownerId, dm.agentId), false);
  assert.equal(await service.active(ownerId, dm.agentId, randomUUID()), false);
  assert.equal(
    await service.active(ownerId, members.at(-1)!, channel.id),
    false,
  );
  assert.equal(
    await service.active(ownerId, settings.at(-1)!.id, channel.id),
    true,
  );
  members.shift();
  assert.equal(await service.active(ownerId, dm.agentId, channel.id), false);
  members.unshift(dm.agentId);
  await assert.rejects(service.renew(ownerId, id), {
    code: "READBACK_CHANGED",
  });
  const next = await service.reserve(ownerId, group);
  await service.renew(ownerId, next);
  channel.revision = randomUUID();
  assert.equal(await service.active(ownerId, dm.agentId, channel.id), false);
  const direct = await service.reserve(ownerId, dm);
  await service.renew(ownerId, direct);
  beforeRead(async () => {
    throw new Error("Unavailable");
  });
  assert.equal(await service.active(ownerId, dm.agentId), false);
  beforeRead();
  assert.equal(await service.active(ownerId, dm.agentId), false);
  const fresh = await service.reserve(ownerId, dm);
  await service.renew(ownerId, fresh);
  settings[0] = { ...settings[0]!, revision: randomUUID() };
  assert.equal(await service.active(ownerId, dm.agentId), false);
});

test("a stalled settings check releases the written turn and cannot re-enable a timed-out listener", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { service, ownerId, dm, beforeRead } = fixture(context);
  const id = await service.reserve(ownerId, dm);
  await service.renew(ownerId, id);
  const blocked = barrier();
  beforeRead(() => blocked.promise);
  const listening = service.active(ownerId, dm.agentId);
  context.mock.timers.tick(1_000);
  assert.equal(await listening, false);
  beforeRead();
  blocked.resolve();
  await assert.rejects(service.renew(ownerId, id), {
    code: "READBACK_CHANGED",
  });
  assert.equal(await service.active(ownerId, dm.agentId), false);
});
