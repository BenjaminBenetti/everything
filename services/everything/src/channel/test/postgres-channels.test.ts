import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { channelLimits } from "@everything/conversation-contracts/channel";
import { PostgresAgentRepository } from "../../agent/repository/postgres-agent-repository.js";
import { PostgresMessageRepository } from "../../conversation/repository/postgres-message-repository.js";
import { PostgresChannelRepository } from "../repository/postgres-channel-repository.js";
import { PostgresChannelMessageRepository } from "../repository/postgres-channel-message-repository.js";
import { ChannelMemberEntity } from "../schema/channel-entity.js";
import { channelDatabase, skipDatabase } from "./channel-database.js";

test(
  "owned channel membership, revision conflicts, history bounds, teammate deletion and DM separation",
  { skip: skipDatabase },
  async (context) => {
    const database = await channelDatabase(context);
    const drift = await database.driver.createSchemaBuilder().log();
    assert.deepEqual(
      drift.upQueries.map((q) => q.query),
      [],
    );
    const agents = new PostgresAgentRepository(database);
    const channels = new PostgresChannelRepository(database);
    const messages = new PostgresChannelMessageRepository(database);
    const direct = new PostgresMessageRepository(database);
    const owner = { ownerId: "owner" };
    const other = { ownerId: "other" };
    const a = await agents.create(owner, { name: "Avery", systemPrompt: "A" });
    const b = await agents.create(owner, { name: "Blair", systemPrompt: "B" });
    const c = await agents.create(other, { name: "Casey", systemPrompt: "C" });
    const input = {
      name: "  Project  ",
      memberIds: [b.id, a.id],
      followUpLimit: 128,
    };
    for (const memberIds of [
      [],
      [a.id, a.id.toUpperCase()],
      [a.id, randomUUID()],
      [a.id, c.id],
    ]) {
      await assert.rejects(channels.create(owner, { ...input, memberIds }));
    }
    for (const followUpLimit of [-1, 0.5, channelLimits.maxFollowUpLimit + 1])
      await assert.rejects(
        channels.create(owner, { ...input, followUpLimit }),
        { code: "CHANNEL_SETTINGS_INVALID" },
      );
    assert.deepEqual(await channels.list(owner), []);
    const original = await channels.create(owner, input);
    assert.equal(original.name, "Project");
    assert.deepEqual(original.memberIds, [b.id, a.id]);
    assert.deepEqual(await channels.list(owner), [original]);
    const scope = { ...owner, channelId: original.id };
    const foreign = { ...other, channelId: original.id };
    const first = { ...scope, agentId: a.id };
    assert.deepEqual(
      (await channels.participants(scope)).map((agent) => agent.id),
      [b.id, a.id],
    );
    assert.deepEqual(await channels.participants(foreign), []);
    assert.deepEqual(await channels.list(other), []);
    assert.equal(await channels.getById(other, original.id), undefined);
    await channels.delete(other, original.id);
    await assert.rejects(channels.update(foreign, original.revision, input), {
      code: "CHANNEL_NOT_FOUND",
    });
    await assert.rejects(
      channels.update(scope, original.revision, {
        ...input,
        memberIds: [a.id, c.id],
      }),
      { code: "AGENT_NOT_FOUND" },
    );
    await assert.rejects(
      database
        .getRepository(ChannelMemberEntity)
        .insert({ ...scope, id: randomUUID(), agentId: c.id, position: 2 }),
      { code: "23503", constraint: "channel_members_agent_fkey" },
    );
    await assert.rejects(messages.post(foreign, "foreign"), {
      code: "CHANNEL_NOT_FOUND",
    });
    await assert.rejects(
      messages.deliver({ ...scope, agentId: c.id }, "not a member"),
      { code: "AGENT_NOT_FOUND" },
    );
    const user = await messages.post(scope, "first");
    const answer = await messages.deliver(first, "second");
    const last = await messages.deliver({ ...scope, agentId: b.id }, "third");
    assert.deepEqual((await messages.page(scope)).messages, [
      user,
      answer,
      last,
    ]);
    assert.deepEqual(
      (await messages.history(first, { through: answer.id, after: user.id }))
        .messages,
      [answer],
    );
    assert.deepEqual((await messages.page(scope, last.id)).messages, [
      user,
      answer,
    ]);
    assert.deepEqual((await messages.page(foreign)).messages, []);
    assert.deepEqual((await direct.page(first)).messages, []);
    const dm = await direct.append(first, "user", "private");
    assert.deepEqual((await messages.page(scope, dm.id)).messages, []);
    const second = await channels.create(owner, input);
    const elsewhere = await messages.post(
      { ...owner, channelId: second.id },
      "elsewhere",
    );
    assert.deepEqual((await messages.page(scope, elsewhere.id)).messages, []);
    assert.deepEqual(
      (await messages.history(first, { through: elsewhere.id })).messages,
      [],
    );

    const edited = await channels.update(scope, original.revision, {
      name: "Plans",
      memberIds: [b.id],
      followUpLimit: 0,
    });
    assert.deepEqual(edited.memberIds, [b.id]);
    assert.equal(edited.followUpLimit, 0);
    await assert.rejects(channels.update(scope, original.revision, input), {
      code: "CHANNEL_CHANGED",
    });
    await assert.rejects(messages.history(first, { through: last.id }), {
      code: "AGENT_NOT_FOUND",
    });
    await assert.rejects(messages.deliver(first, "stale"), {
      code: "AGENT_NOT_FOUND",
    });
    assert.deepEqual(
      [...(await channels.sessionOwners(scope))].sort(),
      [a.id, b.id].sort(),
    );
    await channels.update(scope, edited.revision, {
      ...input,
      memberIds: [a.id, b.id],
    });
    assert.deepEqual(
      (await messages.history(first, { through: last.id })).messages,
      [user, answer, last],
    );
    await direct.reset(first, dm.id, async () => {});
    assert.deepEqual((await messages.page(scope)).messages, [
      user,
      answer,
      last,
    ]);
    await agents.delete(owner, a.id);
    assert.deepEqual((await channels.getById(owner, original.id))?.memberIds, [
      b.id,
    ]);
    assert.deepEqual((await messages.page(scope)).messages[1]?.sender, {
      id: a.id,
      name: a.name,
      avatarId: a.avatarId,
    });
    await agents.delete(owner, b.id);
    await assert.rejects(messages.post(scope, "no recipients"), {
      code: "CHANNEL_EMPTY",
    });
    assert.deepEqual((await messages.page(scope)).messages, [
      user,
      answer,
      last,
    ]);
    await channels.delete(owner, original.id);
    assert.deepEqual(await messages.list(scope), []);
    assert.equal((await channels.list(owner)).length, 1);
  },
);
