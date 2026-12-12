import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { InferenceEffort } from "@everything/provider-contracts/inference";
import type { ArtifactWorkbench } from "../../artifact/service/artifact-workbench.js";
import { xaiReasoning } from "../../provider/adapter/advertised-reasoning.js";
import type { WorkspaceTools } from "../../workspace/interface/workspace-tools.js";
import { FileSystemWorkspaces } from "../../workspace/service/file-system-workspaces.js";
import { PiInferenceRuntimeFactory } from "../adapter/pi-inference-runtime.js";
import { PiModelCapabilities } from "../adapter/pi-model-capabilities.js";
import { PiSessionFactory } from "../adapter/pi-session-factory.js";
import { CompactionFailedError } from "../error/runtime-errors.js";
import { testApiDocumentation } from "./api-documentation-fixtures.js";
import { testConversationSearch } from "./conversation-search-fixtures.js";
import { stoppedFleet } from "./fleet-mcp-fixtures.js";

/** Wire fields that distinguish the effort, budget, cache, and tools for each request. */
interface RequestBody {
  reasoning?: { effort: string };
  max_output_tokens: number;
  prompt_cache_key?: string;
  tools?: unknown[];
}

/** Deliver a Responses text item and the terminal usage or length stop to Pi's native stream. */
function response(text: string, input = 100, output = 10, incomplete = false) {
  const status = incomplete ? "incomplete" : "completed";
  const events = [
    {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        status,
        content: [{ type: "output_text", text }],
      },
    },
    {
      type: `response.${status}`,
      response: {
        id: "res_fixture",
        status,
        ...(incomplete && {
          incomplete_details: { reason: "max_output_tokens" },
        }),
        usage: {
          input_tokens: input,
          output_tokens: output,
          total_tokens: input + output,
        },
      },
    },
  ];
  return new Response(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

/** Cross the configured threshold with a large second reply, so Pi must summarize history and a turn prefix. */
async function fixture(
  context: TestContext,
  effort: InferenceEffort,
  levels: readonly string[] | undefined,
  truncatePrefix = false,
) {
  const directory = await mkdtemp(
    path.join(tmpdir(), "everything-compaction-effort-"),
  );
  const workspaces = new FileSystemWorkspaces(directory);
  const inference = Object.freeze({
    provider: "grok",
    model: "fixture-model",
    effort,
    contextLimit: 256_000,
  } as const);
  const reasoning = xaiReasoning({
    capabilities: { reasoning_effort: levels },
  });
  const requests: RequestBody[] = [];
  const factory = new PiSessionFactory(
    new PiInferenceRuntimeFactory(
      {
        async access() {
          return {
            credential: { accessToken: "synthetic" },
            baseUrl: null,
            model: null,
          };
        },
      },
      {
        async select() {
          return {
            id: inference.model,
            name: inference.model,
            contextWindow: 500_000,
            maxOutputTokens: 32_768,
            ...(reasoning && { reasoning }),
          };
        },
      },
      new PiModelCapabilities(),
      async (_input, init) => {
        assert.equal(
          new Headers(init?.headers).get("authorization"),
          "Bearer synthetic",
        );
        requests.push(JSON.parse(String(init?.body)));
        switch (requests.length) {
          case 1:
            return response("First reply");
          // 240,100 tokens crosses 256,000 minus the 16,384 reserve. The reply alone fills the 20,000 retained tokens.
          case 2:
            return response("abcd".repeat(20_100), 220_000, 20_100);
          case 3:
            return response("History checkpoint");
          case 4:
            return response("Turn prefix checkpoint", 100, 10, truncatePrefix);
          case 5:
            return response("Next reply");
          default:
            throw new Error("Unexpected provider request");
        }
      },
    ),
    workspaces,
    {} as ArtifactWorkbench,
    {} as WorkspaceTools,
    stoppedFleet,
    testApiDocumentation,
    testConversationSearch,
  );
  const session = await factory.create(
    {
      id: "teammate",
      ownerId: "owner",
      name: "Helper",
      avatarId: "avatar-01",
      systemPrompt: "Help.",
      createdAt: "",
      inference,
    },
    async () => {},
  );
  context.after(async () => {
    await session.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const cwd = workspaces.directory("teammate");
  const entries = () =>
    SessionManager.continueRecent(
      cwd,
      path.join(cwd, ".pi", "sessions"),
    ).getEntries();
  await session.prompt("First turn");
  return { session, requests, entries };
}

for (const [selected, levels, ordinary, summary] of [
  ["high", ["low", "medium", "high"], "high", "medium"],
  ["max", ["minimal", "low", "max"], "max", "low"],
  ["xhigh", ["minimal", "xhigh"], "xhigh", "minimal"],
  ["medium", ["medium", "high"], "medium", "medium"],
  ["low", ["low", "medium"], "low", "low"],
  ["minimal", ["minimal", "medium"], "minimal", "minimal"],
  ["off", ["none", "medium"], "none", "none"],
  ["high", ["none", "high"], "high", "none"],
  ["high", ["high"], "high", undefined],
  ["off", [], undefined, undefined],
  ["off", undefined, undefined, undefined],
] as const) {
  test(`automatic compaction with ${selected} selected and ${levels === undefined ? "unreported" : levels.join("/") || "no"} levels`, async (context) => {
    const { session, requests, entries } = await fixture(
      context,
      selected,
      levels,
    );
    await session.prompt("Second turn");
    await session.prompt("Continue after compaction");
    assert.deepEqual(
      requests.map((request) => request.reasoning?.effort),
      [ordinary, ordinary, summary, summary, ordinary],
    );
    assert.deepEqual(
      requests.map((request) => request.max_output_tokens),
      [32768, 32768, 13107, 8192, 32768],
    );
    assert.deepEqual(
      requests.map((request) => Boolean(request.prompt_cache_key)),
      [true, true, false, false, true],
    );
    assert.deepEqual(
      requests.map((request) => Boolean(request.tools?.length)),
      [true, true, false, false, true],
    );
    const saved = entries();
    const checkpoints = saved.filter((entry) => entry.type === "compaction");
    assert.equal(checkpoints.length, 1);
    assert.match(
      checkpoints[0]!.summary,
      /History checkpoint[\s\S]+Turn prefix checkpoint/,
    );
    assert.deepEqual(
      saved
        .filter((entry) => entry.type === "thinking_level_change")
        .map((entry) => entry.thinkingLevel),
      [selected],
    );
  });
}

test("an incomplete turn-prefix summary still fails compaction and saves no partial checkpoint", async (context) => {
  const { session, requests, entries } = await fixture(
    context,
    "high",
    ["medium", "high"],
    true,
  );
  await assert.rejects(session.prompt("Second turn"), CompactionFailedError);
  assert.deepEqual(
    requests.map((request) => request.reasoning?.effort),
    ["high", "high", "medium", "medium"],
  );
  assert.ok(!entries().some((entry) => entry.type === "compaction"));
});
