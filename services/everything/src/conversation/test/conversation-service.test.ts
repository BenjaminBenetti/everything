import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentNotFoundError } from "../../agent/error/agent-errors.js";
import type { AgentCatalog } from "../../agent/interface/agent-catalog.js";
import type { AgentDefinition } from "../../agent/model/agent.js";
import type {
  AgentSessionFactory,
  MessageDelivery,
} from "../../runtime/interface/agent-session.js";
import type {
  MonitorActivity,
  MonitorLifecycle,
  MonitorOperations,
} from "../../monitor/interface/monitor-operations.js";
import type { ConversationMessageStore } from "../interface/message-repository.js";
import type { MainThreadReset } from "../interface/main-thread-reset.js";
import type { ConversationMessage } from "../model/message.js";
import { ConversationService } from "../service/conversation-service.js";
import type { EffectiveModel } from "@everything/provider-contracts/inference";

/** Build controllable test doubles for testing concurrency independently of Pi and PostgreSQL. */
function fixture(
  monitors?: Pick<MonitorLifecycle, "stopAgent"> &
    Pick<MonitorOperations, "list"> &
    MonitorActivity,
  reset?: MainThreadReset,
) {
  const recorded: Array<ConversationMessage & { agentId: string }> = [];
  const writes: string[] = [];
  const running = new Set<string>();
  const completions = new Map<string, () => void>();
  const deleted = new Set<string>();
  const lifecycle: string[] = [];
  const deliveries: MessageDelivery[] = [];
  let queued = false;
  let created = 0;
  let disposed = 0;
  let peakConcurrency = 0;
  let inference: AgentDefinition["inference"] = null;
  let modelInfo: EffectiveModel | undefined;
  const agents: Pick<AgentCatalog, "get" | "delete"> = {
    /** Reject identities that do not own the definition. */
    async get(ownerId, id) {
      if (ownerId !== "owner" || deleted.has(id))
        throw new AgentNotFoundError();
      return {
        id,
        ownerId,
        name: "User chosen name",
        systemPrompt: "Reply deliberately",
        avatarId: "avatar-01",
        inference,
        createdAt: "",
      };
    },
    /** Record deletion for ownership and lifecycle checks. */
    async delete(_owner, id) {
      lifecycle.push(`definition-deleted:${id}`);
      deleted.add(id);
    },
  };
  const messages: ConversationMessageStore = {
    /** Record only explicitly submitted visible messages. */
    async append({ ownerId, agentId }, role, text) {
      assert.equal(ownerId, "owner");
      const message = {
        id: String(recorded.length + 1),
        agentId,
        role,
        text,
        createdAt: "",
        attachments: [],
      };
      recorded.push(message);
      writes.push(`append:${role}:${text}`);
      return message;
    },
    /** Record a teammate reply committed together with its update. */
    async deliver({ ownerId, agentId }, text) {
      assert.equal(ownerId, "owner");
      const message = {
        id: String(recorded.length + 1),
        agentId,
        role: "assistant" as const,
        text,
        createdAt: "",
        attachments: [],
      };
      recorded.push(message);
      writes.push(`deliver:${text}`);
      return message;
    },
    /** Read the requested agent's messages. */
    async page({ ownerId, agentId }) {
      assert.equal(ownerId, "owner");
      return {
        messages: recorded.filter((message) => message.agentId === agentId),
        nextCursor: null,
      };
    },
  };
  const sessions: AgentSessionFactory = {
    /** Create a deferred runtime so tests control prompt completion. */
    async create(agent: AgentDefinition, sendMessage) {
      created++;
      deliveries.push(sendMessage);
      return {
        id: "session-" + agent.id,
        modelInfo,
        compacting: false,
        compactionStartedAt: null,
        lastToolName: undefined,
        typing: false,
        get background() {
          return {
            running: queued,
            mainRunning: false,
            failed: false,
            activeCount: 0,
          };
        },
        /** Remain active until aborted, reply through the delivery tool, or reject on a provider failure. */
        async prompt(text) {
          if (text === "error") throw new Error("secret provider detail");
          if (text.startsWith("reply:")) return sendMessage(text.slice(6));
          assert.equal(
            running.has(agent.id),
            false,
            "An agent cannot have overlapping turns",
          );
          running.add(agent.id);
          peakConcurrency = Math.max(peakConcurrency, running.size);
          await new Promise<void>((resolve) => {
            completions.set(agent.id, resolve);
          });
          running.delete(agent.id);
        },
        /** Stop only this agent's active turn. */
        async abort() {
          completions.get(agent.id)?.();
        },
        /** Record lifecycle cleanup. */
        async dispose() {
          lifecycle.push(`runtime-disposed:${agent.id}`);
          disposed++;
        },
      };
    },
  };
  return {
    service: new ConversationService(
      agents,
      messages,
      sessions,
      {
        /** Record removal of the agent's working directory. */
        async remove(agentId) {
          lifecycle.push(`files-removed:${agentId}`);
        },
      },
      monitors,
      reset,
    ),
    lifecycle,
    recorded,
    running,
    writes,
    deliveries,
    /** The mailbox can have queued work even with no visible background activity. */
    queue(value: boolean) {
      queued = value;
    },
    /** Simulate a durable profile edit between turns. */
    selectModel(selection: AgentDefinition["inference"]) {
      inference = selection;
    },
    /** Change what the provider will report on the next session opening. */
    advertise(info: EffectiveModel) {
      modelInfo = info;
    },
    /** Read counters after asynchronous work settles. */
    metrics() {
      return { created, disposed, peakConcurrency };
    },
  };
}

test("reset refuses active turns and pending monitor delivery without interrupting work or leaking ownership", async () => {
  let delivering = false;
  const f = fixture(
    {
      stopAgent: async () => assert.fail("reset must not stop monitors"),
      runningCount: () => 0,
      list: () =>
        delivering
          ? [
              {
                id: "monitor",
                command: "build",
                cwd: null,
                origin: "main",
                startedAt: "",
                timeoutSeconds: 5,
                log: "",
              },
            ]
          : [],
    },
    {
      reset: async () => assert.fail("no storage change was authorized"),
      recover: async () => {},
    },
  );
  await f.service.send("owner", "one", { text: "Working" });
  const busy = { code: "CONVERSATION_BUSY", status: 409 };
  await assert.rejects(
    f.service.reset("other", "one", null),
    AgentNotFoundError,
  );
  await assert.rejects(f.service.reset("owner", "one", "1"), busy);
  assert.equal(f.running.has("one"), true);
  delivering = true;
  await assert.rejects(f.service.reset("owner", "two", null), busy);
  assert.equal(f.metrics().disposed, 0);
  await f.service.close();
  await assert.rejects(f.service.reset("owner", "one", null), {
    code: "SHUTTING_DOWN",
  });
  assert.deepEqual(f.writes, ["append:user:Working"]);
});

test("reset refuses a stored session that no longer matches the loaded one", async () => {
  const f = fixture(undefined, {
    reset: (_scope, _last, release) => release("another-session"),
    recover: async () => {},
  });
  await f.service.send("owner", "one", { text: "error" });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(f.service.reset("owner", "one", "1"), {
    code: "CONVERSATION_CHANGED",
  });
  assert.equal(f.metrics().disposed, 0);
  await f.service.close();
});

test("work queued while reset waits on storage is not stopped", async () => {
  const f = fixture(undefined, {
    async reset(_scope, _last, release) {
      f.queue(true);
      await release();
    },
    recover: async () => {},
  });
  await f.service.send("owner", "one", { text: "error" });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(f.service.reset("owner", "one", "1"), {
    code: "CONVERSATION_BUSY",
  });
  assert.equal(f.metrics().disposed, 0);
  assert.equal((await f.service.status("owner", "one")).status, "running");
  await f.service.close();
});

test("a reset serializes sends and wakeups and prevents old delivery callbacks from writing again", async () => {
  let finish!: () => void;
  let prepared!: () => void;
  const hold = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    prepared = resolve;
  });
  const scope = { ownerId: "owner", agentId: "one" };
  const order: string[] = [];
  const f = fixture(undefined, {
    async reset(target, lastMessageId, release) {
      assert.deepEqual(target, scope);
      assert.equal(lastMessageId, "1");
      await release();
      prepared();
      await hold;
      order.push("reset");
    },
    async recover() {
      order.push("recover");
    },
  });
  await f.service.send("owner", "one", { text: "error" });
  await new Promise((resolve) => setImmediate(resolve));
  f.queue(true);
  await assert.rejects(f.service.reset("owner", "one", "1"), {
    code: "CONVERSATION_BUSY",
  });
  f.queue(false);
  assert.equal(f.metrics().disposed, 0);
  const reset = f.service.reset("owner", "one", "1");
  await ready;
  const next = f.service.send("owner", "one", { text: "New" });
  const wakeup = f.service.withSubagents(scope, true, async () => {
    order.push("wakeup");
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["recover"]);
  assert.equal(f.metrics().disposed, 1);
  finish();
  await Promise.all([reset, next, wakeup]);
  assert.deepEqual(order, ["recover", "reset", "recover", "wakeup"]);
  await assert.rejects(f.deliveries[0]!("Stale reply"), /Session closed/);
  assert.deepEqual(f.writes, ["append:user:error", "append:user:New"]);
  assert.equal(f.metrics().created, 2);
  await f.service.close();
});

test("applied model info stays pinned across metadata reads and identical saves until actual runtime recreation", async () => {
  const f = fixture();
  const selection = {
    provider: "chatgpt",
    model: "gpt-6.1-terra",
    effort: "off",
  } as const;
  const initial: EffectiveModel = {
    provider: "chatgpt",
    model: selection.model,
    contextWindow: 200000,
    contextSource: "fallback",
    imageInput: true,
    imageSource: "documentation",
  };
  f.selectModel(selection);
  f.advertise(initial);
  assert.equal(await f.service.appliedModel("owner", "one"), null);
  await f.service.send("owner", "one", { text: "first" });
  assert.deepEqual(await f.service.appliedModel("owner", "one"), initial);
  const fresh = {
    ...initial,
    contextWindow: 16384,
    contextSource: "provider" as const,
  };
  f.advertise(fresh);
  f.selectModel({ ...selection });
  await f.service.send("owner", "one", { text: "same settings" });
  assert.deepEqual(await f.service.appliedModel("owner", "one"), initial);
  assert.equal(f.metrics().created, 1);
  f.selectModel({ ...selection, effort: "low" });
  await f.service.send("owner", "one", { text: "changed settings" });
  assert.deepEqual(await f.service.appliedModel("owner", "one"), fresh);
  assert.equal(f.metrics().created, 2);
  await assert.rejects(
    f.service.appliedModel("stranger", "one"),
    AgentNotFoundError,
  );
  await f.service.close();
  assert.equal(await f.service.appliedModel("owner", "one"), null);
  assert.equal(
    f.recorded.length,
    3,
    "runtime recreation preserves one conversation's history",
  );
});

test("serializes rapid messages, interrupting earlier turns without overlapping them", async () => {
  const f = fixture();
  await Promise.all(
    ["first", "second", "third"].map((text) =>
      f.service.send("owner", "one", { text: text }),
    ),
  );
  assert.deepEqual(
    f.recorded.map((message) => message.text),
    ["first", "second", "third"],
  );
  assert.equal(f.metrics().created, 1);
  assert.equal(f.metrics().peakConcurrency, 1);
  assert.equal((await f.service.status("owner", "one")).status, "running");
  await f.service.interrupt("owner", "one");
  assert.equal((await f.service.status("owner", "one")).status, "idle");
  await f.service.close();
});

test("editing model settings reloads the runtime on the next turn without creating another conversation", async () => {
  const f = fixture();
  await f.service.send("owner", "one", { text: "Before editing" });
  f.selectModel({
    provider: "anthropic",
    model: "selected-model",
    effort: "high",
  });
  await f.service.send("owner", "one", { text: "After editing" });
  assert.equal(f.metrics().created, 2);
  assert.equal(f.metrics().disposed, 1);
  assert.equal(f.metrics().peakConcurrency, 1);
  assert.deepEqual(
    (await f.service.list("owner", "one")).messages.map(
      (message) => message.text,
    ),
    ["Before editing", "After editing"],
  );
  await f.service.close();
});

test("user messages are appended without updates, and teammate replies are delivered with one", async () => {
  const f = fixture();
  await f.service.send("owner", "one", {
    text: "reply:Needs your choice: A or B?",
  });
  while (f.writes.length < 2)
    await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.writes, [
    "append:user:reply:Needs your choice: A or B?",
    "deliver:Needs your choice: A or B?",
  ]);
  await f.service.close();
});

test("different agents can run concurrently and shutdown aborts both", async () => {
  const f = fixture();
  await Promise.all([
    f.service.send("owner", "one", { text: "a" }),
    f.service.send("owner", "two", { text: "b" }),
  ]);
  assert.equal(f.metrics().peakConcurrency, 2);
  await f.service.close();
  assert.equal(f.running.size, 0);
  assert.equal(f.metrics().disposed, 2);
  await assert.rejects(f.service.send("owner", "one", { text: "late" }), {
    code: "SHUTTING_DOWN",
  });
});

test("ownership is checked before reading messages or creating a runtime", async () => {
  const f = fixture();
  await assert.rejects(f.service.send("outsider", "one", { text: "steal" }), {
    code: "AGENT_NOT_FOUND",
  });
  await assert.rejects(f.service.list("outsider", "one"), {
    code: "AGENT_NOT_FOUND",
  });
  await assert.rejects(f.service.interrupt("outsider", "one"), {
    code: "AGENT_NOT_FOUND",
  });
  assert.equal(f.metrics().created, 0);
  assert.equal(f.recorded.length, 0);
});

test("provider failures surface safe status and retain the user's saved message", async () => {
  const f = fixture();
  await f.service.send("owner", "one", { text: "error" });
  await new Promise((resolve) => setImmediate(resolve));
  const status = await f.service.status("owner", "one");
  assert.equal(status.status, "error");
  assert.equal(status.error?.includes("secret"), false);
  assert.equal(f.recorded[0]?.text, "error");
  await f.service.close();
});

test("shutdown tolerates an agent deleted while shutdown waits for its lock", async () => {
  const f = fixture();
  await f.service.send("owner", "one", { text: "work" });
  await Promise.all([f.service.delete("owner", "one"), f.service.close()]);
  assert.equal(f.running.size, 0);
  assert.equal(f.metrics().disposed, 1);
});

test("deletion stops the runtime, removes desired state, then cleans up the workspace", async () => {
  const f = fixture();
  await f.service.send("owner", "one", { text: "work" });
  await f.service.delete("owner", "one");
  assert.equal(f.running.size, 0);
  assert.deepEqual(f.lifecycle, [
    "runtime-disposed:one",
    "definition-deleted:one",
    "files-removed:one",
  ]);
  await assert.rejects(f.service.send("owner", "one", { text: "later" }), {
    code: "AGENT_NOT_FOUND",
  });
});

test("status adds the teammate's running monitors after checking ownership, loaded or not", async () => {
  const running = new Map([["one", 2]]);
  const counted: string[] = [];
  const f = fixture({
    list: () => [],
    /** Stopping a teammate's work ends its monitors, as the monitor service does. */
    async stopAgent(agentId, stopWork) {
      running.delete(agentId);
      await stopWork?.();
    },
    /** Report the scripted count for exactly the requested owner and teammate. */
    runningCount({ ownerId, agentId }) {
      counted.push(`${ownerId}:${agentId}`);
      return running.get(agentId) ?? 0;
    },
  });
  const unloaded = await f.service.status("owner", "one");
  assert.equal(unloaded.monitorCount, 2, "monitors outlive a runtime reload");
  assert.equal(unloaded.mainRunning, false);
  await f.service.send("owner", "one", { text: "Keep going" });
  const working = await f.service.status("owner", "one");
  assert.equal(working.mainRunning, true);
  assert.equal(working.monitorCount, 2);
  assert.equal((await f.service.status("owner", "two")).monitorCount, 0);
  await assert.rejects(f.service.status("intruder", "one"), AgentNotFoundError);
  await f.service.interrupt("owner", "one");
  const stopped = await f.service.status("owner", "one");
  assert.equal(stopped.monitorCount, 0);
  assert.equal(stopped.mainRunning, false);
  assert.deepEqual(counted, [
    "owner:one",
    "owner:one",
    "owner:two",
    "owner:one",
  ]);
  await f.service.close();
});
