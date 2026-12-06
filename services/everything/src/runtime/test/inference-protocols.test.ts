import assert from "node:assert/strict";
import { test } from "node:test";
import type { InferenceSelection } from "@everything/provider-contracts/inference";
import { PiInferenceRuntimeFactory } from "../adapter/pi-inference-runtime.js";
import { PiModelCapabilities } from "../adapter/pi-model-capabilities.js";
import { HttpModelDiscovery } from "../../provider/adapter/http-model-discovery.js";
import { ProviderModelService } from "../../provider/service/provider-models.js";
import type { ProviderAccess } from "../../provider/interface/provider-access.js";

/** Encode provider events as a completed SSE response for the native SDKs. */
function stream(events: { type: string; [key: string]: unknown }[]): Response {
  return new Response(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

test("fresh selection and runtime creation use optional ChatGPT limits through the shared resolver", async () => {
  const id = "unlisted-context-fixture";
  let metadata: Record<string, number> = {};
  const connections: ProviderAccess = {
    /** Supply only a synthetic owner-scoped OAuth credential. */
    async access(ownerId, provider) {
      assert.equal(ownerId, "owner");
      assert.equal(provider, "chatgpt");
      return {
        credential: { accessToken: "oauth-fixture" },
        baseUrl: null,
        model: null,
      };
    },
  };
  const capabilities = new PiModelCapabilities();
  const discovery = new HttpModelDiscovery(async (input, init) => {
    assert.equal(String(input), "https://api.openai.com/v1/models");
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bearer oauth-fixture",
    );
    return Response.json({
      models: [{ slug: id, visibility: "list", ...metadata }],
    });
  });
  const choices = new ProviderModelService(
    connections,
    discovery,
    capabilities,
  );
  const bodies: Record<string, unknown>[] = [];
  const factory = new PiInferenceRuntimeFactory(
    connections,
    choices,
    capabilities,
    async (input, init) => {
      assert.equal(String(input), "https://api.openai.com/v1/responses");
      bodies.push(JSON.parse(String(init?.body)));
      return stream([
        { type: "response.created", response: { id: "response" } },
        {
          type: "response.completed",
          response: { id: "response", status: "completed", output: [] },
        },
      ]);
    },
  );
  const [listed] = await choices.list("owner", "chatgpt");
  assert.equal(listed!.id, id);
  const selection: InferenceSelection = {
    provider: "chatgpt",
    model: id,
    effort: listed!.defaultEffort,
  };
  const initial = await factory.create("owner", selection);
  assert.equal(initial.model.contextWindow, 200000);
  assert.equal(initial.model.maxTokens, 4096);
  for (const contextWindow of [65536, 4096]) {
    metadata = { context_window: contextWindow, max_output_tokens: 8192 };
    const selected = await choices.select("owner", selection);
    assert.equal(selected.contextWindow, contextWindow);
    assert.equal(selected.maxOutputTokens, 8192);
    const runtime = await factory.create("owner", selection);
    assert.equal(runtime.model.contextWindow, contextWindow);
    assert.equal(runtime.model.maxTokens, Math.min(contextWindow, 8192));
    assert.equal(runtime.model.id, id);
    assert.equal(runtime.model.provider, "openai");
    assert.equal(runtime.model.api, "openai-responses");
    assert.equal(runtime.model.baseUrl, "https://api.openai.com/v1");
    await runtime.models.completeSimple(
      runtime.model,
      {
        messages: [{ role: "user", content: "Hello", timestamp: 1 }],
      },
      { maxTokens: 2048 },
    );
    assert.equal(bodies.at(-1)!.model, id);
    assert.equal(bodies.at(-1)!.max_output_tokens, undefined);
  }
  // Existing runtimes stay pinned until recreated; metadata refresh does not replace their history.
  assert.equal(initial.model.contextWindow, 200000);
  assert.equal(bodies.length, 2);
});

test("ChatGPT uses owner-specific OAuth with the public Responses protocol and selected effort", async () => {
  const requests: { body: Record<string, unknown>; token: string | null }[] =
    [];
  const factory = new PiInferenceRuntimeFactory(
    {
      /** Give simultaneous owners distinct credentials for the same provider. */
      async access(ownerId, provider) {
        assert.equal(provider, "chatgpt");
        return {
          credential: { accessToken: `oauth-${ownerId}` },
          baseUrl: null,
          model: "o3-mini",
        };
      },
    },
    {
      /** Selection validation is exercised by provider-model tests; this list reports two levels. */
      async select(_ownerId, selection) {
        return {
          id: selection.model,
          name: selection.model,
          reasoning: { levels: { low: "low", high: "high" } },
        };
      },
    },
    new PiModelCapabilities(),
    async (input, init) => {
      assert.equal(String(input), "https://api.openai.com/v1/responses");
      requests.push({
        body: JSON.parse(String(init?.body)),
        token: new Headers(init?.headers).get("authorization"),
      });
      return stream([
        { type: "response.created", response: { id: "response" } },
        {
          type: "response.completed",
          response: {
            id: "response",
            status: "completed",
            output: [],
            usage: {
              input_tokens: 2,
              output_tokens: 1,
              total_tokens: 3,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens_details: { reasoning_tokens: 0 },
            },
          },
        },
      ]);
    },
  );
  const selection: InferenceSelection = {
    provider: "chatgpt",
    model: "o3-mini",
    effort: "high",
  };
  const first = await factory.create("first", selection);
  const second = await factory.create("second", selection);
  const messages = [{ role: "user" as const, content: "Hello", timestamp: 1 }];
  await first.models.completeSimple(
    first.model,
    { messages },
    { reasoning: "high", maxTokens: 4096 },
  );
  await second.models.completeSimple(
    second.model,
    { messages },
    { reasoning: "low", maxTokens: 4096 },
  );
  assert.equal(requests.length, 2);
  assert.deepEqual(
    requests.map((item) => item.token),
    ["Bearer oauth-first", "Bearer oauth-second"],
  );
  for (const { body } of requests) {
    assert.equal(body.model, "o3-mini");
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.ok(Array.isArray(body.input));
    assert.equal(body.max_output_tokens, undefined);
  }
  assert.equal(
    (requests[0]!.body.reasoning as { effort: string }).effort,
    "high",
  );
  assert.equal(
    (requests[1]!.body.reasoning as { effort: string }).effort,
    "low",
  );
});

test("Claude uses the official messages endpoint and sends the selected reported effort through Pi", async () => {
  const requests: Record<string, unknown>[] = [];
  const factory = new PiInferenceRuntimeFactory(
    {
      /** The connection stores a versioned API address; the SDK appends its own versioned path. */
      async access() {
        return {
          credential: { apiKey: "test-claude-key" },
          baseUrl: "https://api.anthropic.com/v1",
          model: "claude-sonnet-4-6",
        };
      },
    },
    {
      /** Runtime behavior is independent from separately tested availability validation. */
      async select(_ownerId, selection) {
        return {
          id: selection.model,
          name: selection.model,
          reasoning: { levels: { high: "high" } },
        };
      },
    },
    new PiModelCapabilities(),
    async (input, init) => {
      assert.equal(new URL(String(input)).pathname, "/v1/messages");
      assert.equal(new URL(String(input)).origin, "https://api.anthropic.com");
      assert.equal(
        new Headers(init?.headers).get("x-api-key"),
        "test-claude-key",
      );
      requests.push(JSON.parse(String(init?.body)));
      return stream([
        {
          type: "message_start",
          message: {
            id: "message",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 2, output_tokens: 0 },
          },
        },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 0 },
        },
        { type: "message_stop" },
      ]);
    },
  );
  const runtime = await factory.create("owner", {
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    effort: "high",
  });
  await runtime.models.completeSimple(
    runtime.model,
    { messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
    { reasoning: "high" },
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.model, "claude-sonnet-4-6");
  assert.deepEqual(requests[0]!.thinking, {
    type: "adaptive",
    display: "summarized",
  });
  assert.deepEqual(requests[0]!.output_config, { effort: "high" });
});

test("a compatible model's name grants no effort, so every request leaves the server's own setting intact", async () => {
  const id = "qwen3.8-flash-next-unsloth-ud-iq4_xs";
  const capabilities = new PiModelCapabilities();
  // Neither the model's name nor its packaging suffix stands in for effort metadata.
  assert.deepEqual(
    capabilities.describe("openai-compatible", { id, name: id }),
    {
      id,
      name: id,
      efforts: ["off"],
      defaultEffort: "off",
      effortSource: "unknown",
      speeds: ["standard"],
      contextWindow: 200000,
      contextSource: "fallback",
    },
  );
  const requests: Record<string, unknown>[] = [];
  const factory = new PiInferenceRuntimeFactory(
    {
      /** Supply the configured alias exactly as advertised by the local server. */
      async access() {
        return {
          credential: { apiKey: "owner-key" },
          baseUrl: "http://local.test/v1",
          model: id,
        };
      },
    },
    {
      /** Skip validation so even efforts the model doesn't offer reach the runtime's own check. */
      async select(_ownerId, selection) {
        return { id: selection.model, name: selection.model };
      },
    },
    capabilities,
    async (input, init) => {
      assert.equal(String(input), "http://local.test/v1/chat/completions");
      assert.equal(
        new Headers(init?.headers).get("authorization"),
        "Bearer owner-key",
      );
      requests.push(JSON.parse(String(init?.body)));
      return new Response(
        `data: ${JSON.stringify({
          id: "completion",
          object: "chat.completion.chunk",
          created: 1,
          model: id,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "Done" },
              finish_reason: "stop",
            },
          ],
        })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  );
  for (const effort of ["low", "medium", "xhigh", "off"] as const) {
    const runtime = await factory.create("owner", {
      provider: "openai-compatible",
      model: id,
      effort,
    });
    const reply = await runtime.models.completeSimple(
      runtime.model,
      { messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
      effort === "off" ? {} : { reasoning: effort },
    );
    assert.equal(reply.stopReason, "stop");
    assert.equal(requests.at(-1)!.model, id);
    assert.equal(requests.at(-1)!.reasoning_effort, undefined, effort);
    assert.equal(requests.at(-1)!.enable_thinking, undefined, effort);
  }
  assert.equal(requests.length, 4);
});

test("every effort offered from a provider's listed levels reaches the request as that provider's value", async () => {
  const capabilities = new PiModelCapabilities();
  const discovered = {
    id: "gpt-6.1-terra",
    name: "GPT-6.1 Terra",
    reasoning: {
      levels: {
        off: "none",
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: "xhigh",
        max: null,
      },
    },
  };
  const bodies: Record<string, unknown>[] = [];
  const factory = new PiInferenceRuntimeFactory(
    {
      /** Only the API audience's own host is configured. */
      async access() {
        return {
          credential: { accessToken: "oauth-owner" },
          baseUrl: null,
          model: null,
        };
      },
    },
    {
      /** Return the discovered model with its listed levels, as selection validation does. */
      async select() {
        return discovered;
      },
    },
    capabilities,
    async (input, init) => {
      assert.equal(String(input), "https://api.openai.com/v1/responses");
      bodies.push(JSON.parse(String(init?.body)));
      return stream([
        { type: "response.created", response: { id: "response" } },
        {
          type: "response.completed",
          response: { id: "response", status: "completed", output: [] },
        },
      ]);
    },
  );
  const { efforts } = capabilities.describe("chatgpt", discovered);
  assert.deepEqual(efforts, ["off", "low", "high", "xhigh"]);
  for (const effort of efforts) {
    const runtime = await factory.create("owner", {
      provider: "chatgpt",
      model: discovered.id,
      effort,
    });
    await runtime.models.completeSimple(
      runtime.model,
      { messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
      effort === "off" ? {} : { reasoning: effort },
    );
    assert.equal(
      (bodies.at(-1)!.reasoning as { effort: string }).effort,
      effort === "off" ? "none" : effort,
      effort,
    );
  }
});

test("a Claude model known only from its reported capabilities receives adaptive thinking with the chosen effort", async () => {
  const requests: Record<string, unknown>[] = [];
  const capabilities = new PiModelCapabilities();
  const discovered = {
    id: "claude-next",
    name: "Claude Next",
    reasoning: {
      levels: {
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: null,
        max: "max",
      },
    },
  };
  const factory = new PiInferenceRuntimeFactory(
    {
      /** The connection stores a versioned API address. */
      async access() {
        return {
          credential: { apiKey: "test-claude-key" },
          baseUrl: "https://api.anthropic.com/v1",
          model: null,
        };
      },
    },
    {
      /** Return the discovered model with its reported levels. */
      async select() {
        return discovered;
      },
    },
    capabilities,
    async (input, init) => {
      assert.equal(new URL(String(input)).origin, "https://api.anthropic.com");
      requests.push(JSON.parse(String(init?.body)));
      return stream([
        {
          type: "message_start",
          message: {
            id: "message",
            type: "message",
            role: "assistant",
            model: "claude-next",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 2, output_tokens: 0 },
          },
        },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 0 },
        },
        { type: "message_stop" },
      ]);
    },
  );
  const { efforts } = capabilities.describe("anthropic", discovered);
  assert.deepEqual(efforts, ["low", "medium", "high", "max"]);
  for (const effort of efforts) {
    // The model reports no way to turn thinking off, so Off was never offered.
    if (effort === "off") continue;
    const runtime = await factory.create("owner", {
      provider: "anthropic",
      model: discovered.id,
      effort,
    });
    await runtime.models.completeSimple(
      runtime.model,
      { messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
      { reasoning: effort },
    );
    assert.deepEqual(requests.at(-1)!.thinking, {
      type: "adaptive",
      display: "summarized",
    });
    assert.deepEqual(requests.at(-1)!.output_config, { effort });
  }
});
