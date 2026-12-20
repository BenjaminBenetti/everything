import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  channelLimits,
  type ChannelMessagePage,
} from "@everything/conversation-contracts/channel";
import { PostgresAgentRepository } from "../../agent/repository/postgres-agent-repository.js";
import { PostgresMessageRepository } from "../../conversation/repository/postgres-message-repository.js";
import { PostgresChannelRepository } from "../repository/postgres-channel-repository.js";
import { PostgresChannelMessageRepository } from "../repository/postgres-channel-message-repository.js";
import { ChannelMemberEntity } from "../schema/channel-entity.js";
import { channelInput } from "../../runtime/prompt/channel-agent-prompt.js";
import { channelHistoryTool } from "../../runtime/tool/channel-history-tool.js";
import type { ChannelTurn } from "../interface/channel-sessions.js";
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

test(
  "an uncapped directory and a late joiner's paginated prompt preserve the same committed order and pass boundary",
  { skip: skipDatabase },
  async (context) => {
    const database = await channelDatabase(context);
    const owners = new PostgresAgentRepository(database);
    const channels = new PostgresChannelRepository(database);
    const messages = new PostgresChannelMessageRepository(database);
    const owner = { ownerId: "owner" };
    const a = await owners.create(owner, { name: "Maya", systemPrompt: "A" });
    const b = await owners.create(owner, { name: "Ellis", systemPrompt: "B" });
    const settings = { name: "Older", memberIds: [a.id], followUpLimit: 128 };
    const first = await channels.create(owner, settings);
    for (let i = 0; i < 102; i++)
      await channels.create(owner, { ...settings, name: "Other " + i });
    const directory = await channels.list(owner);
    assert.equal(directory.length, 103);
    assert.ok(directory.some((channel) => channel.id === first.id));
    const scope = { ...owner, channelId: first.id };
    const text = "x".repeat(280);
    // Interleave simultaneous publications, then take the durable sequence as the reading order.
    for (let i = 0; i < 36; i++) {
      await Promise.all([
        messages.post(scope, "Owner " + i + text),
        messages.deliver({ ...scope, agentId: a.id }, "Maya " + i + text),
        messages.post(scope, "Another " + i + text),
      ]);
    }
    await channels.update(scope, first.revision, {
      ...settings,
      memberIds: [a.id, b.id],
    });
    const boundary = await messages.post(scope, "Welcome Ellis");
    const saved = await messages.list(scope);
    assert.equal(new Set(saved.map((message) => message.text)).size, 109);
    const latest = await messages.page(scope);
    assert.equal(latest.messages.length, 100);
    const earlier = await messages.page(scope, latest.nextCursor!);
    assert.equal(earlier.nextCursor, null);
    assert.deepEqual([...earlier.messages, ...latest.messages], saved);
    await messages.deliver(
      { ...scope, agentId: a.id },
      "Arrived during the pass",
    );
    const turn: ChannelTurn = {
      name: first.name,
      channelId: first.id,
      remainingFollowUps: 4,
      members: [a, b].map(({ id, name }) => ({ id, name })),
      through: boundary.id,
      sendMessage: async () => assert.fail("read-only prompt"),
      history: (before, after) =>
        messages.history(
          { ...scope, agentId: b.id },
          {
            through: boundary.id,
            ...(before ? { before } : {}),
            ...(after ? { after } : {}),
          },
        ),
    };
    const full = JSON.parse(await channelInput(turn, undefined, 256000));
    assert.equal(full.remainingFollowUps, 4);
    assert.deepEqual(full.messages, saved);
    const incremental = JSON.parse(
      await channelInput(turn, saved[50]!.id, 256000),
    );
    assert.deepEqual(incremental.messages, saved.slice(51));
    const short = JSON.parse(await channelInput(turn, undefined, 4000));
    assert.ok(short.messages.length < saved.length);
    const collected = [...short.messages];
    let before: string | null = short.earlierMessagesBefore;
    const read = channelHistoryTool(turn);
    const seen = new Set<string>();
    while (before) {
      assert.ok(!seen.has(before));
      seen.add(before);
      const result = await read.execute(
        "history",
        { before },
        undefined,
        undefined,
        {} as never,
      );
      const content = result.content[0]!;
      assert.equal(content.type, "text");
      const previous: ChannelMessagePage = JSON.parse(content.text);
      collected.unshift(...previous.messages);
      before = previous.nextCursor;
    }
    assert.ok(seen.size >= 2);
    assert.deepEqual(collected, saved);
  },
);
