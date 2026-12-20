import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { PostgresAgentRepository } from "../../agent/repository/postgres-agent-repository.js";
import { AgentService } from "../../agent/service/agent-service.js";
import { PostgresMessageRepository } from "../../conversation/repository/postgres-message-repository.js";
import { ConversationService } from "../../conversation/service/conversation-service.js";
import type { ChannelTurn } from "../interface/channel-sessions.js";
import { PostgresChannelRepository } from "../repository/postgres-channel-repository.js";
import { PostgresChannelMessageRepository } from "../repository/postgres-channel-message-repository.js";
import { ChannelService } from "../service/channel-service.js";
import { channelDatabase, skipDatabase } from "./channel-database.js";

test(
  "new posts, stop, edits, teammate and channel removal drain only affected work and fence late tools",
  { skip: skipDatabase, timeout: 20_000 },
  async (context) => {
    const database = await channelDatabase(context);
    const directory = new PostgresAgentRepository(database);
    const owner = { ownerId: "owner" };
    const a = await directory.create(owner, {
      name: "Avery",
      systemPrompt: "a",
    });
    const b = await directory.create(owner, {
      name: "Blair",
      systemPrompt: "b",
    });
    const channels = new PostgresChannelRepository(database);
    const messages = new PostgresChannelMessageRepository(database);
    const settings = { name: "Shared", memberIds: [a.id], followUpLimit: 0 };
    const one = await channels.create(owner, settings);
    const two = await channels.create(owner, settings);
    const first = { ...owner, channelId: one.id };
    const second = { ...owner, channelId: two.id };
    const entered: {
      turn: ChannelTurn;
      signal: AbortSignal;
      release: () => void;
      agentId: string;
    }[] = [];
    const disposed = new Set<ChannelTurn>();
    const forgotten: string[] = [];
    const service = new ChannelService(channels, messages, {
      async respond(agent, turn, signal) {
        let resolve!: () => void;
        const promise = new Promise<void>((done) => {
          resolve = done;
        });
        entered.push({ turn, signal, release: resolve, agentId: agent.id });
        // Deliberately ignore abort until released, like a tool that is slow to settle.
        await promise;
        disposed.add(turn);
      },
      async forget({ channelId, agentId }) {
        forgotten.push(channelId + agentId);
      },
    });
    context.after(async () => {
      for (const call of entered) call.release();
      await service.close();
    });
    const at = async (index: number) => {
      for (let attempt = 0; attempt < 300; attempt++) {
        const item = entered[index];
        if (item) return item;
        await delay(5);
      }
      assert.fail("Turn did not start");
    };
    await service.send(first, "initial");
    const old = await at(0);
    await old.turn.sendMessage("published");
    await service.send(second, "other");
    const independent = await at(1);
    const [middle, latest] = await Promise.all([
      service.send(first, "middle"),
      service.send(first, "latest"),
    ]);
    assert.equal(old.signal.aborted, true);
    assert.equal(independent.signal.aborted, false);
    await assert.rejects(old.turn.sendMessage("too late"));
    assert.equal(entered.length, 2);
    old.release();
    const fresh = await at(2);
    assert.equal(fresh.turn.through, latest);
    assert.equal(disposed.has(old.turn), true);
    const history = (await fresh.turn.history()).messages;
    assert.deepEqual(
      history.map((m) => m.text),
      ["initial", "published", "middle", "latest"],
    );
    assert.equal(history[2]?.id, middle);
    assert.deepEqual(
      (await independent.turn.history()).messages.map((m) => m.text),
      ["other"],
    );
    await assert.rejects(service.stop({ ...first, ownerId: "other" }), {
      code: "CHANNEL_NOT_FOUND",
    });
    assert.equal(fresh.signal.aborted, false);
    await service.stop({ ...first, channelId: first.channelId.toUpperCase() });
    assert.equal(fresh.signal.aborted, true);
    assert.equal((await service.snapshot(first)).activity.status, "stopped");
    await assert.rejects(fresh.turn.sendMessage("after stop"));
    fresh.release();

    await service.send(first, "next");
    const next = await at(3);
    const renamed = await service.update(first, one.revision, {
      ...settings,
      name: "New",
      memberIds: [b.id],
    });
    assert.equal(next.signal.aborted, true);
    await assert.rejects(next.turn.history());
    await assert.rejects(next.turn.sendMessage("after removal"));
    next.release();
    await service.send(first, "for Blair");
    const joined = await at(4);
    assert.equal(joined.agentId, b.id);
    assert.deepEqual(
      (await joined.turn.history()).messages.map((m) => m.text),
      ["initial", "published", "middle", "latest", "next", "for Blair"],
    );
    await assert.rejects(service.delete(first, one.revision), {
      code: "CHANNEL_CHANGED",
    });
    assert.equal(joined.signal.aborted, false);
    const deleting = service.delete(first, renamed.revision);
    await new Promise<void>((resolve) =>
      joined.signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    await assert.rejects(joined.turn.sendMessage("gone"));
    joined.release();
    await deleting;
    assert.deepEqual(forgotten.sort(), [one.id + a.id, one.id + b.id].sort());
    await assert.rejects(service.snapshot(first), {
      code: "CHANNEL_NOT_FOUND",
    });
    assert.equal(independent.signal.aborted, false);
    await independent.turn.sendMessage("still here");

    const removed: string[] = [];
    const dm = new ConversationService(
      new AgentService(directory, { validate: async () => {} }),
      new PostgresMessageRepository(database),
      { create: async () => assert.fail("a direct session must not open") },
      {
        remove: async (id) => {
          removed.push(id);
        },
      },
      undefined,
      undefined,
      service,
    );
    const removal = dm.delete(owner.ownerId, a.id.toUpperCase());
    await new Promise<void>((resolve) =>
      independent.signal.addEventListener("abort", () => resolve(), {
        once: true,
      }),
    );
    assert.deepEqual(removed, []);
    await assert.rejects(service.send(second, "cannot reopen"), {
      code: "AGENT_NOT_FOUND",
    });
    await assert.rejects(independent.turn.sendMessage("after deletion"));
    independent.release();
    await removal;
    assert.deepEqual(removed, [a.id]);
    const snapshot = await service.snapshot(second);
    assert.deepEqual(snapshot.channel.memberIds, []);
    assert.deepEqual(
      snapshot.messages.map((m) => m.text),
      ["other", "still here"],
    );
    await dm.close();

    await service.update(second, two.revision, {
      ...settings,
      memberIds: [b.id],
    });
    await service.send(second, "before drain");
    const last = await at(5);
    const closing = service.close();
    assert.equal(last.signal.aborted, true);
    await assert.rejects(service.send(second, "closed"), {
      code: "SHUTTING_DOWN",
    });
    await assert.rejects(last.turn.sendMessage("late"));
    last.release();
    await closing;
    assert.equal(disposed.size, entered.length);
  },
);
