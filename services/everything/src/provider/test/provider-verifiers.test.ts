import assert from "node:assert/strict";
import { test } from "node:test";
import { CompatibleConnectionVerifier } from "../adapter/compatible-connection-verifier.js";
import { AnthropicConnectionVerifier } from "../adapter/anthropic-connection-verifier.js";
import { ChatGptConnectionVerifier } from "../adapter/chatgpt-connection-verifier.js";
import { XaiConnectionVerifier } from "../adapter/xai-connection-verifier.js";

/** Emit provider-shaped JSON without a live account or billable request. */
function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("compatible verification checks the first listed model the server doesn't declare non-text, at the supplied address, keyless", async () => {
  const requests: string[] = [];
  const adapter = new CompatibleConnectionVerifier(async (input, init) => {
    const url = String(input);
    requests.push(url);
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("authorization"), null);
    if (url.endsWith("/models"))
      return json({
        data: [
          { id: "image-maker", architecture: { output_modalities: ["image"] } },
          // Names never steer the choice, toward a small model or away from an embedding one.
          { id: "embedding-model" },
          { id: "local-mini" },
        ],
      });
    assert.equal(url, "http://models.local:11434/v1/chat/completions");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "embedding-model");
    assert.equal(body.max_tokens, 1024);
    return json({
      choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
    });
  });
  assert.equal(
    await adapter.verify({
      credential: {},
      baseUrl: "http://models.local:11434/v1",
      model: null,
    }),
    "embedding-model",
  );
  // One model list and one check: no other candidate is tried.
  assert.equal(requests.length, 2);
});

test("an explicit compatible model works without a model-list endpoint and sends the saved key", async () => {
  const adapter = new CompatibleConnectionVerifier(async (input, init) => {
    assert.ok(String(input).endsWith("/chat/completions"));
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bearer test-key",
    );
    return json({
      choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
    });
  });
  assert.equal(
    await adapter.verify({
      credential: { apiKey: "test-key" },
      baseUrl: "https://example.test/v1",
      model: "chosen",
    }),
    "chosen",
  );
});

test("Claude verification checks the first listed model on the actual messages endpoint after authenticated discovery", async () => {
  let checks = 0;
  const adapter = new AnthropicConnectionVerifier(async (input, init) => {
    const url = String(input);
    assert.equal(init?.redirect, "error");
    const headers = new Headers(init?.headers);
    assert.ok(
      headers.get("x-api-key") === "test-key" ||
        headers.get("authorization") === "Bearer test-key",
    );
    if (url.includes("/models"))
      return json({
        data: [{ id: "claude-sonnet" }, { id: "claude-haiku" }],
        has_more: false,
      });
    checks++;
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "claude-sonnet");
    return json({
      type: "message",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "OK" }],
    });
  });
  assert.equal(
    await adapter.verify({
      credential: { apiKey: "test-key" },
      baseUrl: null,
      model: null,
    }),
    "claude-sonnet",
  );
  assert.equal(checks, 1);
});

test("provider HTTP failures explain the status and recovery without leaking response bodies", async () => {
  const cases: [number, RegExp][] = [
    [400, /rejected the test request.*request format/],
    [401, /credentials.*API key/],
    [402, /payment or credits.*billing/],
    [403, /denied access.*permission/],
    [404, /endpoint or model.*exact model name/],
    [405, /request method.*API base address/],
    [422, /rejected the test request.*request format/],
    [429, /rate or usage limit.*quota/],
    [503, /server error.*availability/],
  ];
  for (const [status, description] of cases) {
    const adapter = new CompatibleConnectionVerifier(async () =>
      json(
        { error: { message: "secret-key and private upstream details" } },
        status,
      ),
    );
    await assert.rejects(
      adapter.verify({
        credential: { apiKey: "secret-key" },
        baseUrl: "https://example.test/v1",
        model: "chosen",
      }),
      (error: Error) => {
        assert.ok(!error.message.includes("secret-key"));
        assert.ok(!error.message.includes("private upstream details"));
        assert.ok(error.message.includes(`HTTP ${status}`));
        assert.match(error.message, description);
        return true;
      },
    );
  }
});

test("compatible checks allow reasoning before requiring a visible answer", async () => {
  let requests = 0;
  const adapter = new CompatibleConnectionVerifier(async (_input, init) => {
    requests++;
    const budget = JSON.parse(String(init?.body)).max_tokens;
    assert.ok(budget <= 1024, "connection checks must stay bounded");
    // Model a server that spends its first 64 tokens on reasoning.
    return json({
      choices: [
        {
          message: {
            reasoning_content: "private reasoning",
            content: budget > 64 ? "OK" : null,
          },
          finish_reason: budget > 64 ? "stop" : "length",
        },
      ],
    });
  });
  assert.equal(
    await adapter.verify({
      credential: {},
      baseUrl: "http://models.local/v1",
      model: "reasoning-model",
    }),
    "reasoning-model",
  );
  assert.equal(requests, 1);
});

test("compatible response failures distinguish token exhaustion, empty answers, refusals, and invalid responses", async () => {
  const cases: { response: unknown; description: RegExp }[] = [
    {
      response: {
        choices: [
          {
            message: { content: null, reasoning_content: "private reasoning" },
            finish_reason: "length",
          },
        ],
      },
      description: /reasoning but no answer.*output limit.*1024/,
    },
    {
      response: {
        choices: [{ message: { content: null }, finish_reason: "length" }],
      },
      description: /no text.*output limit/,
    },
    {
      response: {
        choices: [
          {
            message: { content: null, reasoning: "private reasoning" },
            finish_reason: "stop",
          },
        ],
      },
      description: /reasoning but no text answer.*chat template/,
    },
    {
      response: {
        choices: [{ message: { content: "  " }, finish_reason: "stop" }],
      },
      description: /completed the request.*empty message/,
    },
    {
      response: {
        choices: [
          { message: { content: null }, finish_reason: "content_filter" },
        ],
      },
      description: /refused or filtered.*content settings/,
    },
    {
      response: {
        choices: [
          {
            message: { content: null, refusal: "private refusal" },
            finish_reason: "stop",
          },
        ],
      },
      description: /refused or filtered.*content settings/,
    },
    {
      response: {
        choices: [{ message: { content: null }, finish_reason: "tool_calls" }],
      },
      description: /requested a tool.*text chat/,
    },
    {
      response: {
        choices: [
          { message: { content: ["private content"] }, finish_reason: "stop" },
        ],
      },
      description: /unexpected format.*text answer/,
    },
    {
      response: {
        choices: [
          { message: { content: "OK" }, finish_reason: "private status" },
        ],
      },
      description: /without a supported completion status/,
    },
    {
      response: { choices: [] },
      description: /no chat message.*chat\/completions/,
    },
    { response: null, description: /no chat message.*chat\/completions/ },
  ];
  for (const { response, description } of cases) {
    const adapter = new CompatibleConnectionVerifier(async () =>
      json(response),
    );
    await assert.rejects(
      adapter.verify({
        credential: {},
        baseUrl: "http://models.local/v1",
        model: "chosen",
      }),
      (error: Error) => {
        assert.match(error.message, description);
        assert.ok(!error.message.includes("private"));
        return true;
      },
    );
  }
});

test("compatible discovery errors offer an explicit model as a recovery path", async () => {
  for (const response of [json({}, 404), json({ data: {} })]) {
    const adapter = new CompatibleConnectionVerifier(async () => response);
    await assert.rejects(
      adapter.verify({
        credential: {},
        baseUrl: "http://models.local/v1",
        model: null,
      }),
      /model.*API base address.*enter a model name under Advanced settings/,
    );
  }
});

test("compatible transport failures distinguish timeouts, connection failures, and invalid JSON", async () => {
  const cases: { fetcher: typeof fetch; description: RegExp }[] = [
    {
      fetcher: async () => {
        throw new DOMException("private details", "AbortError");
      },
      description: /did not finish the test response within 30 seconds/,
    },
    {
      fetcher: async () => {
        throw new TypeError("private details");
      },
      description: /could not connect.*reachable from Everything/,
    },
    {
      fetcher: async () =>
        new Response("invalid private JSON", {
          headers: { "content-type": "application/json" },
        }),
      description: /invalid JSON.*API base address/,
    },
  ];
  for (const { fetcher, description } of cases) {
    await assert.rejects(
      new CompatibleConnectionVerifier(fetcher).verify({
        credential: {},
        baseUrl: "http://models.local/v1",
        model: "chosen",
      }),
      (error: Error) => {
        assert.match(error.message, description);
        assert.ok(!error.message.includes("private"));
        return true;
      },
    );
  }
});

test("ChatGPT follows the plan-use request contract and requires a completed stream", async () => {
  for (const terminal of [
    "response.completed",
    "response.failed",
    "response.incomplete",
    "missing",
  ]) {
    const adapter = new ChatGptConnectionVerifier(async (input, init) => {
      const url = String(input);
      assert.ok(url.startsWith("https://api.openai.com/v1/"));
      assert.equal(
        new Headers(init?.headers).get("authorization"),
        "Bearer oauth-access",
      );
      if (url.endsWith("/models"))
        return json({
          // The first listed model is checked; names never steer the choice.
          models: [
            { slug: "hidden-mini", visibility: "hide" },
            { slug: "available-model", visibility: "list" },
            { slug: "available-luna-mini", visibility: "list" },
          ],
        });
      const body = JSON.parse(String(init?.body));
      // The plan-use route rejects the string shorthand and max_output_tokens,
      // even though the ordinary Responses API accepts them.
      assert.deepEqual(body, {
        model: "available-model",
        input: [{ role: "user", content: "Reply with OK." }],
        stream: true,
        store: false,
      });
      const events = [
        { type: "response.output_text.delta", delta: "OK" },
        ...(terminal === "missing" ? [] : [{ type: terminal }]),
      ];
      return new Response(
        events
          .map((event) => "data: " + JSON.stringify(event) + "\n\n")
          .join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const verification = adapter.verify({
      credential: { accessToken: "oauth-access" },
      baseUrl: null,
      model: null,
    });
    if (terminal === "response.completed")
      assert.equal(await verification, "available-model");
    else
      await assert.rejects(verification, {
        code: "PROVIDER_VERIFICATION_FAILED",
      });
  }
});

// ===========================================
// xAI
// ===========================================

/** A Responses result with `status`, holding `text` as its answer when given. */
function grokResult(
  status: string,
  text?: string,
  reason?: string,
): Record<string, unknown> {
  return {
    id: "response",
    status,
    ...(reason ? { incomplete_details: { reason } } : {}),
    output: [
      { type: "reasoning", id: "reasoning", summary: [] },
      ...(text === undefined
        ? []
        : [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text, annotations: [] }],
            },
          ]),
    ],
  };
}

/** An xAI API listing `models` and answering checks with `result`, recording each request. */
function xaiApi(
  models: unknown[],
  result: unknown = grokResult("completed", "OK"),
  token = "xai-key",
) {
  const requests: { url: string; body?: Record<string, unknown> }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    assert.equal(init?.redirect, "error");
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      `Bearer ${token}`,
    );
    if (url === "https://api.x.ai/v1/language-models") {
      requests.push({ url });
      return json({ models });
    }
    assert.equal(url, "https://api.x.ai/v1/responses");
    requests.push({ url, body: JSON.parse(String(init?.body)) });
    return json(result);
  };
  return { requests, fetcher };
}

test("xAI verification checks the first listed text model on the Responses API teammates use", async () => {
  const api = xaiApi([
    { id: "grok-imagine", output_modalities: ["image"] },
    // Names never steer the choice, toward a small or fast model.
    { id: "grok-large", output_modalities: ["text"] },
    { id: "grok-mini-fast", output_modalities: ["text"] },
  ]);
  assert.equal(
    await new XaiConnectionVerifier("xai", api.fetcher).verify({
      credential: { apiKey: "xai-key" },
      // An xAI key reaches only the xAI API, whatever a record holds.
      baseUrl: "https://elsewhere.test/v1",
      model: null,
    }),
    "grok-large",
  );
  assert.deepEqual(api.requests, [
    { url: "https://api.x.ai/v1/language-models" },
    {
      url: "https://api.x.ai/v1/responses",
      body: {
        model: "grok-large",
        input: [{ role: "user", content: "Reply with OK." }],
        max_output_tokens: 2048,
        store: false,
      },
    },
  ]);
});

test("a Grok plan sign-in is checked with its access token, and its failures name the sign-in rather than a key", async () => {
  const api = xaiApi(
    [{ id: "grok-plan-model", output_modalities: ["text"] }],
    undefined,
    "grok-plan-token",
  );
  assert.equal(
    await new XaiConnectionVerifier("grok", api.fetcher).verify({
      credential: { accessToken: "grok-plan-token", apiKey: "ignored-key" },
      baseUrl: null,
      model: null,
    }),
    "grok-plan-model",
  );
  assert.equal(api.requests[1]?.url, "https://api.x.ai/v1/responses");
  await assert.rejects(
    new XaiConnectionVerifier("grok", async () => json({}, 401)).verify({
      credential: { accessToken: "grok-plan-token" },
      baseUrl: null,
      model: null,
    }),
    /rejected this Grok sign-in \(HTTP 401\)\. Sign in again/,
  );
  await assert.rejects(
    new XaiConnectionVerifier(
      "grok",
      xaiApi([], undefined, "grok-plan-token").fetcher,
    ).verify({
      credential: { accessToken: "grok-plan-token" },
      baseUrl: null,
      model: null,
    }),
    (error: Error) => {
      assert.match(error.message, /with this sign-in/);
      assert.ok(!/API key|Advanced settings/.test(error.message));
      return true;
    },
  );
});

test("an xAI model chosen under Advanced settings is checked after the key is", async () => {
  const api = xaiApi([{ id: "grok-listed" }]);
  assert.equal(
    await new XaiConnectionVerifier("xai", api.fetcher).verify({
      credential: { apiKey: "xai-key" },
      baseUrl: null,
      model: "grok-alias-latest",
    }),
    "grok-alias-latest",
  );
  assert.equal(api.requests[1]?.body?.model, "grok-alias-latest");
});

test("xAI reports a rejected key as one, including the HTTP 400 xAI answers an incorrect key with", async () => {
  for (const status of [400, 401]) {
    let checks = 0;
    const adapter = new XaiConnectionVerifier("xai", async (input) => {
      if (!String(input).endsWith("/language-models")) checks++;
      return json(
        { error: "Incorrect API key provided: xai-***-secret" },
        status,
      );
    });
    await assert.rejects(
      adapter.verify({
        credential: { apiKey: "xai-key" },
        baseUrl: null,
        model: "grok-chosen",
      }),
      (error: Error) => {
        assert.match(
          error.message,
          new RegExp(`rejected this API key \\(HTTP ${status}\\)`),
        );
        assert.ok(!error.message.includes("secret"));
        return true;
      },
    );
    assert.equal(checks, 0);
  }
  await assert.rejects(
    new XaiConnectionVerifier("xai", async () => json({}, 429)).verify({
      credential: { apiKey: "xai-key" },
      baseUrl: null,
      model: null,
    }),
    /rate or usage limit.*HTTP 429/,
  );
});

test("xAI answers are required, and each other outcome is explained without its contents", async () => {
  const cases: { result: unknown; outcome: RegExp | "accepted" }[] = [
    { result: grokResult("completed", "OK"), outcome: "accepted" },
    {
      result: grokResult("incomplete", "OK", "max_output_tokens"),
      outcome: "accepted",
    },
    {
      result: grokResult("incomplete", undefined, "max_output_tokens"),
      outcome: /still reasoning.*limit of 2048 tokens/,
    },
    {
      result: grokResult("incomplete", "private partial", "content_filter"),
      outcome: /stopped before answering.*content settings/,
    },
    {
      result: grokResult("completed", "  "),
      outcome: /did not return a text answer/,
    },
    {
      result: grokResult("failed", "private text"),
      outcome: /did not return a text answer/,
    },
    {
      result: { status: "completed" },
      outcome: /did not return a text answer/,
    },
  ];
  for (const { result, outcome } of cases) {
    const verification = new XaiConnectionVerifier(
      "xai",
      xaiApi([{ id: "grok-fixture" }], result).fetcher,
    ).verify({ credential: { apiKey: "xai-key" }, baseUrl: null, model: null });
    if (outcome === "accepted")
      assert.equal(await verification, "grok-fixture");
    else
      await assert.rejects(verification, (error: Error) => {
        assert.match(error.message, outcome);
        assert.ok(!error.message.includes("private"));
        return true;
      });
  }
});

test("xAI explains an empty or unexpected model list and an unreachable API", async () => {
  const cases: { fetcher: typeof fetch; description: RegExp }[] = [
    {
      fetcher: xaiApi([{ id: "grok-imagine", output_modalities: ["image"] }])
        .fetcher,
      description: /No Grok text models.*xAI Console/,
    },
    {
      fetcher: async () => json({ data: [{ id: "grok-fixture" }] }),
      description: /unexpected model list/,
    },
    {
      fetcher: async (input) => {
        if (String(input).endsWith("/language-models"))
          return json({ models: [{ id: "grok-fixture" }] });
        throw new TypeError("private details");
      },
      description: /could not connect to the xAI API.*api\.x\.ai/,
    },
    {
      fetcher: async () => {
        throw new TypeError("private details");
      },
      description: /could not connect to the xAI API.*api\.x\.ai/,
    },
    {
      fetcher: async () => {
        throw new DOMException("private details", "AbortError");
      },
      description: /did not answer within 30 seconds/,
    },
  ];
  for (const { fetcher, description } of cases)
    await assert.rejects(
      new XaiConnectionVerifier("xai", fetcher).verify({
        credential: { apiKey: "xai-key" },
        baseUrl: null,
        model: null,
      }),
      (error: Error) => {
        assert.match(error.message, description);
        assert.ok(!error.message.includes("private"));
        return true;
      },
    );
});
