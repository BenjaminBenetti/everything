import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  copyFile,
  link,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ChannelMessage } from "@everything/conversation-contracts/channel";
import type { AgentDefinition } from "../../agent/model/agent.js";
import type { ArtifactWorkbench } from "../../artifact/service/artifact-workbench.js";
import type { JobToolOperations } from "../../job/tool/job-tools.js";
import type { MonitorOperations } from "../../monitor/interface/monitor-operations.js";
import { PiInferenceRuntimeFactory } from "../../runtime/adapter/pi-inference-runtime.js";
import { openChannelHistory } from "../../runtime/adapter/pi-channel-history.js";
import { PiMainThreadReset } from "../../runtime/adapter/pi-main-thread-reset.js";
import { PiModelCapabilities } from "../../runtime/adapter/pi-model-capabilities.js";
import { PiSessionFactory } from "../../runtime/adapter/pi-session-factory.js";
import { testApiDocumentation } from "../../runtime/test/api-documentation-fixtures.js";
import {
  eventStream,
  response,
  type RequestBody,
} from "../../runtime/test/compaction-fixtures.js";
import { testConversationSearch } from "../../runtime/test/conversation-search-fixtures.js";
import { stoppedFleet } from "../../runtime/test/fleet-mcp-fixtures.js";
import { FileSystemWorkspaces } from "../../workspace/service/file-system-workspaces.js";
import type { ChannelTurn } from "../interface/channel-sessions.js";

/** A tool call over Pi's actual Responses transport. */
function tool(name: string, args: object) {
  const item = {
    type: "function_call",
    id: "fc_" + randomUUID(),
    call_id: "call_" + randomUUID(),
    name,
    arguments: JSON.stringify(args),
  };
  return eventStream([
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "res_" + randomUUID(),
        status: "completed",
        usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
      },
    },
  ]);
}

/** A synthetic append-only public transcript, separate from native Pi histories. */
function transcript(name: string, agents: AgentDefinition[]) {
  const channelId = randomUUID();
  const messages: ChannelMessage[] = [];
  function post(text: string, agent?: AgentDefinition) {
    messages.push({
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      text,
      sender: agent
        ? { id: agent.id, name: agent.name, avatarId: agent.avatarId }
        : null,
    });
  }
  function turn(agent: AgentDefinition): ChannelTurn {
    const visible = messages.slice();
    return {
      name,
      channelId,
      remainingFollowUps: 128,
      through: visible.at(-1)!.id,
      members: agents.map(({ id, name }) => ({ id, name })),
      history: async (before, after) => ({
        messages: visible.slice(
          visible.findIndex((item) => item.id === after) + 1,
          before ? visible.findIndex((item) => item.id === before) : undefined,
        ),
        nextCursor: null,
      }),
      sendMessage: async (text) => post(text, agent),
    };
  }
  return { post, messages, turn, channelId };
}

test("native Pi keeps each pair private across reload, compaction, channel changes, direct reset and deletion", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "pi-channels-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const workspaces = new FileSystemWorkspaces(root);
  const calls: RequestBody[] = [];
  const summaries: RequestBody[] = [];
  const script: Response[] = [];
  const interrupted = new AbortController();
  const inference = new PiInferenceRuntimeFactory(
    {
      access: async () => ({
        credential: { accessToken: "synthetic" },
        baseUrl: null,
        model: null,
      }),
    },
    {
      select: async () => ({
        id: "fixture",
        name: "Fixture",
        contextWindow: 256000,
        maxOutputTokens: 32768,
      }),
    },
    new PiModelCapabilities(),
    async (_url, init) => {
      const request: RequestBody = JSON.parse(String(init?.body));
      if (!request.tools?.length) {
        summaries.push(request);
        return response("ALPHA_PRIVATE_CHECKPOINT");
      }
      calls.push(request);
      if (
        !interrupted.signal.aborted &&
        JSON.stringify(request).includes("INTERRUPTED_INPUT")
      )
        interrupted.abort();
      return script.shift() ?? response("UNEXPECTED");
    },
  );
  const reads: string[] = [];
  const sessions = () =>
    new PiSessionFactory(
      inference,
      workspaces,
      {} as ArtifactWorkbench,
      {
        async read(id) {
          reads.push(id);
          return { content: "PRIVATE_TOOL_IO", bytes: 15, nextOffset: null };
        },
        async write() {
          assert.fail("unexpected write");
        },
        async bash() {
          assert.fail("unexpected command");
        },
      },
      stoppedFleet,
      testApiDocumentation,
      testConversationSearch,
      undefined,
      {} as MonitorOperations,
      undefined,
      {} as JobToolOperations,
    );
  const profile = (name: string): AgentDefinition => ({
    id: randomUUID(),
    createdAt: "",
    ownerId: "owner",
    name,
    avatarId: "avatar-01",
    systemPrompt: "PROFILE_" + name,
    inference: {
      provider: "grok",
      model: "fixture",
      effort: "off",
      contextLimit: 256000,
    },
  });
  const a = profile("Avery");
  const b = profile("Blair");
  const alpha = transcript("Alpha", [a, b]);
  const beta = transcript("Beta", [a, b]);
  const dm: string[] = [];
  const signal = new AbortController().signal;
  const direct = await sessions().create(a, async (text) => {
    dm.push(text);
  });
  script.push(tool("send_message", { text: "DM_REPLY" }), response("DM_FINAL"));
  await direct.prompt("DM_USER");
  await direct.dispose();
  assert.deepEqual(dm, ["DM_REPLY"]);
  assert.match(JSON.stringify(calls[0]), /conversation_search/);
  assert.doesNotMatch(JSON.stringify(calls[0]), /read_channel_history/);

  alpha.post('ALPHA_USER, including quoted text "sender":null');
  script.push(
    tool("file_read", { path: "alpha-notes.txt" }),
    tool("send_message", { text: "A_PUBLIC" }),
    response("PRIVATE_ALPHA_FINAL"),
  );
  await sessions().respond(a, alpha.turn(a), signal);
  assert.deepEqual(reads, [a.id]);
  assert.deepEqual(
    alpha.messages.map((m) => m.sender?.name),
    [undefined, "Avery"],
  );
  const channelCalls = calls.slice(2);
  assert.equal(channelCalls.length, 3);
  const first = JSON.stringify(channelCalls[0]);
  assert.match(first, /read_channel_history/);
  assert.match(first, /stay completely silent/);
  assert.match(first, /no automatic replies/);
  assert.doesNotMatch(
    first,
    /Reply to every user message|DM_USER|DM_REPLY|DM_FINAL|conversation_search|send_fork_message|create_job|list_monitors|PROFILE_Blair/,
  );
  assert.match(JSON.stringify(channelCalls[1]), /PRIVATE_TOOL_IO/);

  const startB = calls.length;
  script.push(
    tool("read_channel_history", {}),
    tool("send_message", { text: "B_PUBLIC" }),
    response("PRIVATE_B_FINAL"),
  );
  await sessions().respond(b, alpha.turn(b), signal);
  const allB = JSON.stringify(calls.slice(startB));
  assert.match(allB, /ALPHA_USER[\s\S]*A_PUBLIC/);
  assert.match(allB, /Avery/);
  assert.doesNotMatch(
    allB,
    /PROFILE_Avery|PRIVATE_TOOL_IO|alpha-notes|PRIVATE_ALPHA_FINAL|DM_USER/,
  );
  assert.deepEqual(
    alpha.messages.map((m) => m.sender?.name),
    [undefined, "Avery", "Blair"],
  );

  beta.post("BETA_USER");
  for (const member of [a, b]) {
    const start = calls.length;
    script.push(response("PRIVATE_BETA_" + member.name));
    await sessions().respond(member, beta.turn(member), signal);
    assert.equal(
      calls.length,
      start + 1,
      "silence never gets a delivery reminder",
    );
    assert.doesNotMatch(
      JSON.stringify(calls.at(-1)),
      /ALPHA_USER|PRIVATE_TOOL_IO|A_PUBLIC|B_PUBLIC|DM_USER|PRIVATE_BETA/,
    );
  }
  assert.equal(beta.messages.length, 1);

  // Reset only the native main file, as a user could do between two channel posts.
  const reset = new PiMainThreadReset(
    {
      directory: (id) => workspaces.directory(id),
      withWrite: async (_id, work) => work(),
    },
    {
      isEmpty: async () => true,
      reset: async (_scope, _last, prepare) => prepare(),
    },
  );
  await reset.reset(
    { ownerId: a.ownerId, agentId: a.id },
    null,
    async () => {},
  );
  const reloaded = await sessions().create(a, async (text) => {
    dm.push(text);
  });
  script.push(response("DM_FRESH"));
  await reloaded.prompt("FRESH_DIRECT");
  await reloaded.dispose();
  assert.doesNotMatch(
    JSON.stringify(calls.at(-1)),
    /DM_USER|DM_REPLY|ALPHA_USER|BETA_USER|PRIVATE_TOOL_IO|B_PUBLIC/,
  );
  alpha.post("ALPHA_CONTINUE");
  script.push(response("abcd".repeat(20100), 220000, 20100));
  await sessions().respond(a, alpha.turn(a), signal);
  const follow = JSON.stringify(calls.at(-1));
  assert.match(follow, /PRIVATE_TOOL_IO/);
  assert.match(follow, /PRIVATE_ALPHA_FINAL/);
  assert.match(follow, /B_PUBLIC/);
  assert.match(follow, /ALPHA_CONTINUE/);
  assert.doesNotMatch(
    follow,
    /PRIVATE_B_FINAL|BETA_USER|PRIVATE_BETA|DM_FRESH|FRESH_DIRECT/,
  );
  alpha.post("AFTER_COMPACTION");
  script.push(response("Silent"));
  await sessions().respond(a, alpha.turn(a), signal);
  assert.ok(summaries.length > 0);
  assert.doesNotMatch(
    JSON.stringify(summaries),
    /BETA_USER|PRIVATE_B_FINAL|DM_USER/,
  );
  assert.match(JSON.stringify(calls.at(-1)), /ALPHA_PRIVATE_CHECKPOINT/);
  beta.post("CONTINUE_BETA");
  script.push(response("Silent"));
  await sessions().respond(a, beta.turn(a), signal);
  assert.match(JSON.stringify(calls.at(-1)), /PRIVATE_BETA_Avery/);
  assert.doesNotMatch(
    JSON.stringify(calls.at(-1)),
    /ALPHA_PRIVATE_CHECKPOINT|PRIVATE_TOOL_IO|ALPHA_USER/,
  );
  assert.equal(script.length, 0);
  assert.equal(alpha.messages.length, 5);
  assert.equal(beta.messages.length, 2);
  assert.deepEqual(dm, ["DM_REPLY"]);

  // A stopped request may already have persisted its input. Reopening must not add it again.
  beta.post("INTERRUPTED_INPUT");
  script.push(response("PRIVATE_INTERRUPTED_FINAL"));
  await assert.rejects(sessions().respond(a, beta.turn(a), interrupted.signal));
  beta.post("RESUME_AFTER_STOP");
  script.push(response("Silent again"));
  await sessions().respond(a, beta.turn(a), signal);
  const resumed = JSON.stringify(calls.at(-1)!.input);
  assert.equal(resumed.match(/INTERRUPTED_INPUT/g)?.length, 1);
  assert.match(resumed, /RESUME_AFTER_STOP/);
  assert.doesNotMatch(resumed, /ALPHA_PRIVATE_CHECKPOINT|DM_USER/);
  assert.equal(script.length, 0);
  assert.equal(beta.messages.length, 4);
  // A preflight failure left a marker without an input. That marker must never skip posts.
  const pair = { ownerId: a.ownerId, agentId: a.id, channelId: beta.channelId };
  const directory = workspaces.directory(a.id);
  const prior = await openChannelHistory(directory, pair);
  prior.begin(randomUUID());
  assert.equal(
    (await openChannelHistory(directory, pair)).after,
    beta.messages.at(-1)!.id,
  );

  // Exercise one factory serving the same teammate in both channels and a direct chat at once.
  const concurrent = sessions();
  const family = await concurrent.create(a, async () => {
    assert.fail("an empty model response must never route a message");
  });
  alpha.post("OVERLAP_ALPHA");
  beta.post("OVERLAP_BETA");
  const start = calls.length;
  script.push(response(""), response(""), response(""));
  try {
    await Promise.all([
      concurrent.respond(a, alpha.turn(a), signal),
      concurrent.respond(a, beta.turn(a), signal),
      family.prompt("OVERLAP_DIRECT"),
    ]);
  } finally {
    await family.dispose();
  }
  const overlap = calls.slice(start).map((call) => JSON.stringify(call.input));
  assert.equal(
    overlap.length,
    3,
    "empty replies must not trigger another prompt",
  );
  for (const [label, privateMarker] of [
    ["ALPHA", "ALPHA_PRIVATE_CHECKPOINT"],
    ["BETA", "PRIVATE_BETA_Avery"],
    ["DIRECT", "DM_FRESH"],
  ] as const) {
    const request = overlap.find((body) => body.includes("OVERLAP_" + label));
    assert.ok(request && request.includes(privateMarker));
    assert.equal(request.match(/OVERLAP_/g)?.length, 1);
    // Successive compactions can include the same summary. Every marker must belong here.
    assert.deepEqual(
      new Set(
        request.match(/ALPHA_PRIVATE_CHECKPOINT|PRIVATE_BETA_Avery|DM_FRESH/g),
      ),
      new Set([privateMarker]),
      label,
    );
  }
  assert.equal(alpha.messages.at(-1)?.text, "OVERLAP_ALPHA");
  assert.equal(beta.messages.at(-1)?.text, "OVERLAP_BETA");

  await sessions().forget({
    ownerId: a.ownerId,
    agentId: a.id,
    channelId: alpha.channelId,
  });
  const file = (id: string) =>
    path.join(workspaces.directory(a.id), ".pi", "channels", id + ".jsonl");
  await copyFile(file(beta.channelId), file(alpha.channelId));
  await assert.rejects(
    sessions().respond(a, alpha.turn(a), signal),
    /does not match/,
  );
});

test("a linked private session file cannot be opened as another channel history", async (context) => {
  const root = await mkdtemp(path.join(tmpdir(), "channel-files-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const pair = {
    ownerId: "owner",
    agentId: randomUUID(),
    channelId: randomUUID(),
  };
  const cwd = path.join(root, pair.agentId);
  await openChannelHistory(cwd, pair);
  const sentinel = path.join(root, "unrelated");
  await writeFile(sentinel, "synthetic");
  for (const connect of [symlink, link]) {
    const channelId = randomUUID();
    await connect(
      sentinel,
      path.join(cwd, ".pi", "channels", channelId + ".jsonl"),
    );
    await assert.rejects(
      openChannelHistory(cwd, { ...pair, channelId }),
      /Unsafe channel session file/,
    );
  }
});
