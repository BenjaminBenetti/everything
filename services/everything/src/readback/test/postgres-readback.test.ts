import assert from "node:assert/strict";
import { test } from "node:test";
import { PostgresAgentRepository } from "../../agent/repository/postgres-agent-repository.js";
import { PostgresChannelMessageRepository } from "../../channel/repository/postgres-channel-message-repository.js";
import { PostgresChannelRepository } from "../../channel/repository/postgres-channel-repository.js";
import {
  channelDatabase,
  skipDatabase,
} from "../../channel/test/channel-database.js";
import { PostgresMessageRepository } from "../../conversation/repository/postgres-message-repository.js";
import { ModelActionRewriter } from "../adapter/model-action-rewriter.js";
import { PostgresReadbackRepository } from "../repository/postgres-readback-repository.js";
import { ReadbackService } from "../service/readback-service.js";
import { ListeningService } from "../service/listening-service.js";
import { silence } from "./audio-fixture.js";

test(
  "scoped settings, compare-and-set, actual sender, reset and deletion across both durable logs",
  { skip: skipDatabase },
  async (context) => {
    const db = await channelDatabase(context);
    const agents = new PostgresAgentRepository(db);
    const voices = new PostgresReadbackRepository(db);
    const direct = new PostgresMessageRepository(db);
    const posts = new PostgresChannelMessageRepository(db);
    const channels = new PostgresChannelRepository(db);
    const owner = { ownerId: "synthetic" };
    const other = { ownerId: "foreign" };
    const agent = await agents.create(owner, {
      name: "Kai",
      systemPrompt: "Private profile",
    });
    const agentId = agent.id;
    const voice = {
      provider: "xai",
      voiceName: "Test",
      voiceId: "custom.123",
      rewriteActions: false,
    } as const;
    await assert.rejects(voices.set(other, agentId, null, voice), {
      code: "AGENT_NOT_FOUND",
    });
    const writes = await Promise.allSettled([
      voices.set(owner, agentId, null, voice),
      voices.set(owner, agentId, null, voice),
    ]);
    assert.equal(
      writes.filter((item) => item.status === "fulfilled").length,
      1,
    );
    const saved = (await voices.getById(owner, agentId))!;
    const revision = saved.revision;
    assert.equal(saved.voiceId, voice.voiceId);
    assert.equal(saved.rewriteActions, false);
    assert.deepEqual(await voices.list(other), []);
    assert.equal(await voices.getById(other, agentId), undefined);
    assert.deepEqual(await agents.getById(owner, agentId), agent);

    const scope = { ...owner, agentId };
    const dm = await direct.deliver(scope, "Saved *waves* reply");
    const { id: channelId, revision: channelRevision } = await channels.create(
      owner,
      {
        name: "Channel",
        memberIds: [agentId],
        followUpLimit: 0,
      },
    );
    const post = await posts.deliver({ ...scope, channelId }, "Public");
    const sent: string[] = [];
    const listening = new ListeningService(voices, channels);
    context.after(() => listening.clear());
    const service = new ReadbackService(
      voices,
      direct,
      posts,
      {
        async drain() {},
        voices: async () => assert.fail("Unexpected catalog call"),
        async speak(_owner, selection, text, _signal, beforeSend) {
          await beforeSend?.();
          assert.equal(selection.provider, "xai");
          assert.equal(selection.voiceId, voice.voiceId);
          sent.push(text!);
          return { audio: silence(), voiceName: voice.voiceName };
        },
      },
      listening,
      new ModelActionRewriter(agents, {
        async create() {
          return assert.fail("No model is configured");
        },
      }),
    );
    const reservation = await listening.reserve(owner.ownerId, {
      channelId,
      revision: channelRevision,
      voices: [{ agentId, revision }],
    });
    await listening.renew(owner.ownerId, reservation);
    assert.equal(
      await listening.active(owner.ownerId, agentId, channelId),
      true,
    );
    assert.equal(
      await listening.active(other.ownerId, agentId, channelId),
      false,
    );
    const dmRequest = { agentId, messageId: dm.id, revision, part: 0 };
    const publicRequest = { channelId, messageId: post.id, revision, part: 0 };
    const signal = new AbortController().signal;
    for (const request of [dmRequest, publicRequest]) {
      await assert.rejects(service.message(other.ownerId, request, signal), {
        code: "READBACK_MISSING",
      });
      await service.message(owner.ownerId, request, signal);
    }
    assert.deepEqual(sent, ["Saved reply", "Public"]);
    await direct.reset(scope, dm.id, async () => {});
    await assert.rejects(service.message(owner.ownerId, dmRequest, signal), {
      code: "READBACK_MISSING",
    });
    assert.deepEqual(await voices.getById(owner, agentId), saved);
    await voices.set(owner, agentId, revision, {
      ...voice,
      rewriteActions: true,
    });
    const enabled = (await voices.getById(owner, agentId))!;
    assert.equal(enabled.rewriteActions, true);
    assert.notEqual(enabled.revision, revision);
    assert.deepEqual(await voices.list(other), []);
    assert.equal(
      await listening.active(owner.ownerId, agentId, channelId),
      false,
    );
    await assert.rejects(voices.set(owner, agentId, revision, null), {
      code: "READBACK_CHANGED",
    });
    assert.deepEqual(await voices.getById(owner, agentId), enabled);
    await voices.set(owner, agentId, enabled.revision, voice);
    const disabled = (await voices.getById(owner, agentId))!;
    assert.equal(disabled.rewriteActions, false);
    await voices.set(owner, agentId, disabled.revision, {
      ...voice,
      rewriteActions: true,
    });
    await voices.set(
      owner,
      agentId,
      (await voices.getById(owner, agentId))!.revision,
      null,
    );
    await voices.set(owner, agentId, null, voice);
    const recreated = (await voices.getById(owner, agentId))!;
    assert.equal(recreated.rewriteActions, false);
    await voices.set(owner, agentId, recreated.revision, {
      ...voice,
      rewriteActions: true,
    });
    await assert.rejects(
      service.message(owner.ownerId, publicRequest, signal),
      { code: "READBACK_CHANGED" },
    );
    await agents.delete(owner, agentId);
    assert.deepEqual(await voices.list(owner), []);
    assert.deepEqual(
      await posts.getById({ ...owner, channelId }, post.id),
      post,
    );
    await assert.rejects(
      service.message(owner.ownerId, publicRequest, signal),
      { code: "READBACK_CHANGED" },
    );
    assert.equal(sent.length, 2);
  },
);
