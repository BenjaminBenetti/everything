import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import {
  channelLimits,
  type ChannelMessage,
} from "@everything/conversation-contracts/channel";
import type { AgentDefinition } from "../../agent/model/agent.js";
import type { ChannelTurn } from "../interface/channel-sessions.js";
import { ChannelRun } from "../service/channel-run.js";

/** Exercise the real budget and turn gates without a database, model or clock. */
function fixture(
  names: string[],
  limit: number,
  answer: (name: string, turn: ChannelTurn) => Promise<void>,
) {
  const ownerId = "owner";
  const agents = names.map((name): AgentDefinition => ({
    id: randomUUID(),
    name,
    ownerId,
    systemPrompt: "Private " + name,
    avatarId: "avatar-01",
    createdAt: "",
    inference: null,
  }));
  const messages: ChannelMessage[] = [
    { id: "user", sender: null, text: "Begin", createdAt: "" },
  ];
  const turns: { name: string; through: string }[] = [];
  const channel = {
    id: randomUUID(),
    ownerId,
    createdAt: "",
    name: "Project",
    revision: randomUUID(),
    memberIds: agents.map((agent) => agent.id),
    followUpLimit: limit,
  };
  let active = 0;
  let peak = 0;
  const run = new ChannelRun(
    channel,
    "user",
    { participants: async () => agents },
    {
      async deliver({ agentId }, text) {
        const agent = agents.find((item) => item.id === agentId)!;
        const message = {
          id: String(messages.length),
          text,
          sender: { id: agent.id, name: agent.name, avatarId: agent.avatarId },
          createdAt: "",
        };
        messages.push(message);
        return message;
      },
      async history(_scope, { through }) {
        const end = messages.findIndex((item) => item.id === through);
        return { messages: messages.slice(0, end + 1), nextCursor: null };
      },
    },
    {
      async respond(agent, turn) {
        turns.push({ name: agent.name, through: turn.through });
        peak = Math.max(++active, peak);
        try {
          await answer(agent.name, turn);
        } finally {
          active--;
        }
      },
    },
    (write) => write(),
  );
  return { run, turns, messages, agents, peak: () => peak };
}

test("all members receive a user post, then A → B → A consumes two follow-up rounds, coalescing multiple posts", async () => {
  const reads: string[][] = [];
  let delayed: ChannelTurn | undefined;
  const { run, turns, messages } = fixture(
    ["A", "B"],
    128,
    async (name, turn) => {
      const visible = await turn.history();
      reads.push(visible.messages.map((message) => message.text));
      if (name === "A" && visible.messages.length === 1) {
        delayed = turn;
        await turn.sendMessage("First");
        await turn.sendMessage("Second");
      } else if (name === "B" && visible.messages.length === 3)
        await turn.sendMessage("Third");
    },
  );
  await run.done;
  assert.deepEqual(turns, [
    { name: "A", through: "user" },
    { name: "B", through: "user" },
    { name: "B", through: "2" },
    { name: "A", through: "3" },
  ]);
  assert.deepEqual(reads, [
    ["Begin"],
    ["Begin"],
    ["Begin", "First", "Second"],
    ["Begin", "First", "Second", "Third"],
  ]);
  assert.equal(run.activity.round, 2);
  assert.equal(run.activity.status, "idle");
  assert.deepEqual(run.activity.failedIds, []);
  await assert.rejects(delayed!.sendMessage("late"), /finished/);
  await assert.rejects(delayed!.history(), /finished/);
  assert.equal(messages.length, 4);
});

test("silence ends immediately, a solo speaker never self-wakes and one failure cannot drown out a teammate", async () => {
  const silent = fixture(["A", "B", "C"], 128, async () => {});
  await silent.run.done;
  assert.equal(silent.turns.length, 3);
  assert.equal(silent.messages.length, 1);
  assert.equal(silent.run.activity.round, 0);
  const solo = fixture(["A"], 128, async (_, turn) => turn.sendMessage("Done"));
  await solo.run.done;
  assert.equal(solo.turns.length, 1);
  assert.equal(solo.run.activity.status, "idle");
  const failure = fixture(["A", "B", "C"], 128, async (name, turn) => {
    if (name === "A") throw new Error("private diagnostic");
    if (name === "B") await turn.sendMessage("Ready");
  });
  await failure.run.done;
  assert.deepEqual(
    failure.turns.map((turn) => turn.name),
    ["A", "B", "C", "C"],
  );
  assert.deepEqual(failure.run.activity.failedIds, [failure.agents[0]!.id]);
  assert.deepEqual(
    failure.messages.map((message) => message.text),
    ["Begin", "Ready"],
  );
  assert.doesNotMatch(JSON.stringify(failure.run.activity), /diagnostic/);
});

test("zero, one, default 128 and maximum budgets count complete passes, including the final allowed publications", async () => {
  assert.equal(channelLimits.defaultFollowUpLimit, 128);
  for (const limit of [
    0,
    1,
    channelLimits.defaultFollowUpLimit,
    channelLimits.maxFollowUpLimit,
  ]) {
    const roster = ["A", "B", "C", "D", "E"];
    const available: number[] = [];
    const { run, turns, messages, peak } = fixture(
      roster,
      limit,
      async (name, turn) => {
        available.push(turn.remainingFollowUps);
        await turn.sendMessage(name);
        await turn.sendMessage(name + " again");
      },
    );
    await run.done;
    assert.deepEqual(run.activity, {
      status: "limit",
      round: limit,
      failedIds: [],
      workingIds: [],
    });
    assert.equal(turns.length, roster.length * (1 + limit));
    assert.equal(messages.length, 1 + turns.length * 2);
    assert.equal(peak(), 4);
    for (let i = 0; i <= limit; i++) {
      const pass = turns.slice(i * roster.length, (i + 1) * roster.length);
      assert.deepEqual(
        pass.map((item) => item.name),
        roster,
      );
      assert.equal(new Set(pass.map((item) => item.through)).size, 1);
      assert.deepEqual(
        available.slice(i * roster.length, (i + 1) * roster.length),
        roster.map(() => limit - i),
      );
    }
  }
});
