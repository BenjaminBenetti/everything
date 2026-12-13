import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { InferenceEffort } from "@everything/provider-contracts/inference";
import type { ArtifactWorkbench } from "../../artifact/service/artifact-workbench.js";
import { xaiReasoning } from "../../provider/adapter/advertised-reasoning.js";
import type { WorkspaceTools } from "../../workspace/interface/workspace-tools.js";
import { FileSystemWorkspaces } from "../../workspace/service/file-system-workspaces.js";
import { PiInferenceRuntimeFactory } from "../adapter/pi-inference-runtime.js";
import { PiModelCapabilities } from "../adapter/pi-model-capabilities.js";
import { PiSessionFactory } from "../adapter/pi-session-factory.js";
import { testApiDocumentation } from "./api-documentation-fixtures.js";
import { testConversationSearch } from "./conversation-search-fixtures.js";
import { stoppedFleet } from "./fleet-mcp-fixtures.js";

/** Wire fields that distinguish the effort, budget, cache, and tools for each request. */
export interface RequestBody {
  input: { role: string; content: string | { text?: string }[] }[];
  reasoning?: { effort: string };
  max_output_tokens: number;
  prompt_cache_key?: string;
  tools?: unknown[];
}

/** Deliver a Responses text item and the terminal usage or length stop to Pi's native stream. */
export function response(
  text: string,
  input = 100,
  output = 10,
  incomplete: boolean | string = false,
  tool = false,
) {
  const status = incomplete ? "incomplete" : "completed";
  const item = tool
    ? {
        type: "function_call",
        name: "send_message",
        id: "fc_test",
        call_id: "call_fixture",
        arguments: JSON.stringify({ text }),
      }
    : {
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        status,
        content: [{ type: "output_text", text }],
      };
  const events = [
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: `response.${status}`,
      response: {
        id: "res_fixture",
        status,
        ...(incomplete && {
          incomplete_details: {
            reason:
              typeof incomplete === "string" ? incomplete : "max_output_tokens",
          },
        }),
        usage: {
          input_tokens: input,
          output_tokens: output,
          total_tokens: input + output,
        },
      },
    },
  ];
  return eventStream(events);
}

/** Send synthetic Responses events over the same SSE boundary as the provider. */
export function eventStream(
  events: { type: string; [key: string]: unknown }[],
) {
  return new Response(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

/** Open a real persistent Pi session using an owner-scoped synthetic Responses transport. */
export async function fixture(
  context: TestContext,
  effort: InferenceEffort,
  levels: readonly string[] | undefined,
  answer: (
    body: RequestBody,
    index: number,
    signal?: AbortSignal | null,
  ) => Response | Promise<Response>,
  firstTurn = "First turn",
  contextLimit = 256_000,
) {
  const directory = await mkdtemp(
    path.join(tmpdir(), "everything-compaction-effort-"),
  );
  const workspaces = new FileSystemWorkspaces(directory);
  const inference = Object.freeze({
    provider: "grok",
    model: "fixture-model",
    effort,
    contextLimit,
  } as const);
  const reasoning = xaiReasoning({
    capabilities: { reasoning_effort: levels },
  });
  const requests: RequestBody[] = [];
  const factory = new PiSessionFactory(
    new PiInferenceRuntimeFactory(
      {
        async access(ownerId, provider) {
          assert.equal(ownerId, "owner");
          assert.equal(provider, "grok");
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
        const body: RequestBody = JSON.parse(String(init?.body));
        requests.push(body);
        return answer(body, requests.length, init?.signal);
      },
    ),
    workspaces,
    {} as ArtifactWorkbench,
    {} as WorkspaceTools,
    stoppedFleet,
    testApiDocumentation,
    testConversationSearch,
  );
  const deliveries: string[] = [];
  const open = () =>
    factory.create(
      {
        id: "teammate",
        ownerId: "owner",
        name: "Helper",
        avatarId: "avatar-01",
        systemPrompt: "Help.",
        createdAt: "",
        inference,
      },
      async (text) => {
        deliveries.push(text);
      },
    );
  let session = await open();
  context.after(async () => {
    await session.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const cwd = workspaces.directory("teammate");
  const manager = () =>
    SessionManager.continueRecent(cwd, path.join(cwd, ".pi", "sessions"));
  await session.prompt(firstTurn);
  return {
    get session() {
      return session;
    },
    requests,
    deliveries,
    manager,
    entries: () => manager().getEntries(),
    async reopen() {
      const id = session.id;
      await session.dispose();
      session = await open();
      assert.equal(session.id, id);
    },
  };
}
