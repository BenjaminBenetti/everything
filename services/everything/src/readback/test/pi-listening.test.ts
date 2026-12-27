import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentDefinition } from "../../agent/model/agent.js";
import type { ArtifactWorkbench } from "../../artifact/service/artifact-workbench.js";
import type { ChannelTurn } from "../../channel/interface/channel-sessions.js";
import { PiInferenceRuntimeFactory } from "../../runtime/adapter/pi-inference-runtime.js";
import { PiModelCapabilities } from "../../runtime/adapter/pi-model-capabilities.js";
import { PiSessionFactory } from "../../runtime/adapter/pi-session-factory.js";
import { speechCuePrompt } from "../../runtime/prompt/speech-cue-prompt.js";
import { ReplyingAgentSession } from "../../runtime/service/replying-agent-session.js";
import { testApiDocumentation } from "../../runtime/test/api-documentation-fixtures.js";
import {
  response,
  type RequestBody,
} from "../../runtime/test/compaction-fixtures.js";
import { testConversationSearch } from "../../runtime/test/conversation-search-fixtures.js";
import { stoppedFleet } from "../../runtime/test/fleet-mcp-fixtures.js";
import type { WorkspaceTools } from "../../workspace/interface/workspace-tools.js";
import { FileSystemWorkspaces } from "../../workspace/service/file-system-workspaces.js";
import { barrier } from "./listening-fixture.js";
import { ListeningService } from "../service/listening-service.js";

/** Inspect the actual request projection. Guidance belongs only on its leading system message. */
function check(body: RequestBody, enabled: boolean) {
  const [head, ...rest] = body.input;
  assert.ok(head && ["system", "developer"].includes(head.role));
  const system = JSON.stringify(head.content);
  assert.ok(system.includes("SAVED_PROFILE"));
  assert.equal(system.includes(speechCuePrompt), enabled);
  assert.equal(
    system.split("The owner is listening via Grok").length,
    enabled ? 2 : 1,
  );
  assert.doesNotMatch(JSON.stringify(rest), /listening via Grok/);
  assert.doesNotMatch(system, /UNTRUSTED_VOICE|UNTRUSTED_CHANNEL/);
  return system;
}

test(
  "native Pi reads listening on each warm main prompt, reminder and channel pass without recording guidance in history",
  { timeout: 20_000 },
  async (context) => {
    const root = await mkdtemp(path.join(tmpdir(), "pi-listening-"));
    const workspaces = new FileSystemWorkspaces(root);
    const ownerId = "owner";
    const speaker = (name: string): AgentDefinition => ({
      id: randomUUID(),
      ownerId,
      name,
      createdAt: "",
      avatarId: "avatar-01",
      systemPrompt: "SAVED_PROFILE",
      inference: {
        provider: "chatgpt",
        model: "synthetic",
        effort: "off",
        contextLimit: 256000,
      },
    });
    const first = speaker("Robin");
    const second = speaker("Kai");
    const silent = speaker("Rae");
    const channelId = randomUUID();
    const channel = {
      id: channelId,
      ownerId,
      name: "UNTRUSTED_CHANNEL",
      revision: randomUUID(),
      createdAt: "",
      memberIds: [first.id, second.id, silent.id],
      followUpLimit: 2,
    };
    const settings = [first, second].map(({ id }) => ({
      id,
      ownerId,
      revision: randomUUID(),
      createdAt: "",
      provider: "grok" as const,
      voiceId: "test",
      voiceName: "UNTRUSTED_VOICE",
      rewriteActions: false,
    }));
    const listening = new ListeningService(
      {
        async list(scope) {
          return settings.filter((s) => s.ownerId === scope.ownerId);
        },
        async getById(scope, id) {
          return settings.find(
            (s) => s.id === id && scope.ownerId === s.ownerId,
          );
        },
      },
      {
        async getById(scope, id) {
          if (scope.ownerId === ownerId && id === channelId) return channel;
        },
      },
    );
    const calls: RequestBody[] = [];
    const script: (() => Response | Promise<Response>)[] = [];
    const inference = new PiInferenceRuntimeFactory(
      {
        access: async (_owner, provider) => {
          assert.equal(provider, "chatgpt");
          return {
            credential: { accessToken: "synthetic" },
            baseUrl: null,
            model: null,
          };
        },
      },
      {
        select: async () => ({
          id: "synthetic",
          name: "Test",
          contextWindow: 256000,
          maxOutputTokens: 32768,
        }),
      },
      new PiModelCapabilities(),
      async (_url, init) => {
        calls.push(JSON.parse(String(init?.body)));
        return script.shift()?.() ?? response("");
      },
    );
    const factory = new PiSessionFactory(
      inference,
      workspaces,
      {} as ArtifactWorkbench,
      {} as WorkspaceTools,
      stoppedFleet,
      testApiDocumentation,
      testConversationSearch,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      listening,
    );
    const delivered: string[] = [];
    const main = await factory.create(first, async (text) => {
      delivered.push(text);
    });
    context.after(async () => {
      listening.clear();
      await main.dispose();
      await rm(root, { recursive: true, force: true });
    });
    const sessionId = main.id;
    const direct = { agentId: first.id, revision: settings[0]!.revision };
    await main.prompt("FIRST_OFF");
    check(calls.at(-1)!, false);
    const reservation = await listening.reserve(ownerId, direct);
    await listening.renew(ownerId, reservation);
    assert.equal(calls.length, 1);
    await main.prompt("NEXT_ON");
    check(calls.at(-1)!, true);

    // Even copying the warm session into a private event fork cannot copy this per-run override.
    const finished = barrier();
    const start = calls.length;
    script.push(() => response("PRIVATE_RESULT"));
    await main.subagents!.wakeup(
      { task: "PRIVATE_TASK", context: true },
      {
        observer: {
          accepted() {},
          finished() {
            finished.resolve();
          },
        },
      },
    );
    await finished.promise;
    await main.prompt("AFTER_FORK");
    const after = calls.slice(start);
    assert.equal(after.length, 3);
    assert.match(check(after[0]!, false), /private fork/);
    assert.match(JSON.stringify(after[1]!.input), /PRIVATE_RESULT/);
    check(after[1]!, true);
    check(after[2]!, true);

    listening.revoke(ownerId, reservation);
    await main.prompt("BACK_OFF");
    check(calls.at(-1)!, false);
    assert.equal(main.id, sessionId);
    assert.match(
      JSON.stringify(calls.at(-1)!.input),
      /FIRST_OFF[\s\S]*NEXT_ON[\s\S]*BACK_OFF/,
    );

    // Activate between the initial undelivered answer and its corrective main prompt.
    const remind = await listening.reserve(ownerId, direct);
    const replying = new ReplyingAgentSession(main, () => delivered.length);
    script.push(
      async () => {
        await listening.renew(ownerId, remind);
        return response("PRIVATE_DRAFT");
      },
      () => response("DELIBERATE", 100, 10, false, true),
      () => response(""),
    );
    await replying.prompt("NEEDS_REMINDER");
    check(calls.at(-3)!, false);
    check(calls.at(-2)!, true);
    assert.match(
      JSON.stringify(calls.at(-2)!.input),
      /Internal delivery reminder/,
    );
    check(calls.at(-1)!, true);
    assert.deepEqual(delivered, ["DELIBERATE"]);

    async function pass(agent: AgentDefinition, id: string, enabled: boolean) {
      const through = randomUUID();
      const turn: ChannelTurn = {
        channelId: id,
        name: channel.name,
        through,
        remainingFollowUps: 1,
        members: [first, second, silent].map(({ id, name }) => ({ id, name })),
        history: async () => ({
          messages: [
            { id: through, createdAt: "", sender: null, text: "CHANNEL_POST" },
          ],
          nextCursor: null,
        }),
        sendMessage: async () =>
          assert.fail("A silent response must stay private"),
      };
      const count = calls.length;
      await factory.respond(agent, turn, new AbortController().signal);
      assert.equal(calls.length, count + 1);
      assert.match(check(calls.at(-1)!, enabled), /stay completely silent/);
    }
    await pass(first, channelId, false);
    const group = await listening.reserve(ownerId, {
      channelId,
      revision: channel.revision,
      voices: settings.map(({ id, revision }) => ({ agentId: id, revision })),
    });
    await listening.renew(ownerId, group);
    await main.prompt("DM_WHILE_IN_CHANNEL");
    check(calls.at(-1)!, false);
    await pass(first, channelId, true);
    await pass(second, channelId, true);
    await pass(silent, channelId, false);
    await pass(first, randomUUID(), false);
    await pass(first, channelId, true);
    listening.revoke(ownerId, group);
    await pass(first, channelId, false);

    for (const dir of ["sessions", "channels"]) {
      const folder = path.join(workspaces.directory(first.id), ".pi", dir);
      const logs = (await readdir(folder)).filter((file) =>
        file.endsWith(".jsonl"),
      );
      assert.ok(logs.length);
      for (const file of logs)
        assert.doesNotMatch(
          await readFile(path.join(folder, file), "utf8"),
          /listening via Grok|UNTRUSTED_VOICE/,
        );
    }
    assert.equal(first.systemPrompt, "SAVED_PROFILE");
    assert.equal(script.length, 0);
  },
);
