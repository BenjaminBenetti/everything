import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ArtifactWorkbench,
  WorkbenchContext,
} from "../../artifact/service/artifact-workbench.js";
import { mainAgentPrompt } from "../prompt/main-agent-prompt.js";
import { appToolNames, appTools } from "../tool/app-tools.js";

const agentId = "6f1c1f6e-8c7e-4c4b-9a43-2d8b8f7c8f11";

const context: WorkbenchContext = {
  ownerId: "owner",
  author: { id: "agent", name: "Ada" },
  workspace: "/workspace/agent",
  shared: "/workspace/shared",
  privateDirectory: "/workspace/agent/.pi",
};

test("teammates get every app tool, each described for the model", () => {
  const tools = appTools({} as ArtifactWorkbench, context);
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    [
      "create_app",
      "list_apps",
      "get_app",
      "update_app",
      "delete_app",
      "checkout_app",
      "publish_app",
      "build_app",
      "get_app_build",
      "deploy_app",
      "stop_app",
      "get_app_logs",
      "view_app",
      "list_credentials",
    ].sort(),
  );
  for (const tool of tools) {
    assert.ok(tool.description.length > 40, tool.name);
    assert.doesNotMatch(
      JSON.stringify([
        tool.name,
        tool.label,
        tool.description,
        tool.parameters,
      ]),
      /artifact/i,
    );
    if (
      tool.name !== appToolNames.create &&
      tool.name !== appToolNames.list &&
      tool.name !== appToolNames.credentials
    ) {
      const required: readonly string[] = tool.parameters.required ?? [];
      assert.ok(required.includes("app"), tool.name);
    }
  }
});

test("only deploy_app sets reset access and no teammate tool can make an app public", () => {
  const tools = appTools({} as ArtifactWorkbench, context);
  assert.ok(
    !tools.some((tool) => /public|visibility|share/i.test(tool.name)),
    "no tool changes who can open an app",
  );
  for (const tool of tools) {
    assert.equal(tool.parameters.additionalProperties, false, tool.name);
    assert.doesNotMatch(
      JSON.stringify(tool.parameters),
      /threadResetPermission|threadResetAllowed/,
      tool.name,
    );
    assert.equal(
      JSON.stringify(tool.parameters).includes("teammate-thread-reset"),
      tool.name === appToolNames.deploy,
      tool.name,
    );
    assert.doesNotMatch(
      JSON.stringify(tool.parameters),
      /visibility|\bpublic\b/i,
      tool.name,
    );
  }
  const prompt = mainAgentPrompt({
    id: agentId,
    name: "Ada",
    systemPrompt: "Help.",
  });
  assert.match(prompt, /Apps are private/);
  assert.match(
    prompt,
    /Only when the user asks.+deploy_app.+teammate-thread-reset.+everything-api/,
  );
  assert.match(prompt, /get_app first and preserve other capabilities/);
  assert.match(
    prompt,
    /explicit confirmation each time.+lastMessageId.+Never retry/,
  );
  assert.doesNotMatch(
    prompt,
    /threadResetPermission|teammate-thread-reset.*approv/i,
  );
  assert.match(prompt, /Only the user can make an app public/);
  assert.match(prompt, /you can't/);
});

test("list_apps returns the shared apps under the name the model uses", async () => {
  const apps = [
    {
      slug: "trip-planner",
      title: "Trip planner",
      capabilities: ["everything-api", "teammate-thread-reset"],
    },
  ];
  const workbench = {
    /** Keep the list scoped to the acting teammate's owner. */
    async list(actingContext: WorkbenchContext) {
      assert.equal(actingContext, context);
      return apps;
    },
  } as unknown as ArtifactWorkbench;
  const list = appTools(workbench, context).find(
    (tool) => tool.name === appToolNames.list,
  )!;
  const result = await list.execute(
    "call",
    {} as never,
    undefined,
    undefined,
    undefined as never,
  );
  assert.deepEqual(JSON.parse((result.content[0] as { text: string }).text), {
    apps,
  });
});

test("deploy_app forwards explicit capability requests and removals, and explains backend credentials", async () => {
  const calls: unknown[] = [];
  const workbench = {
    /** Record the owner-bound deployment settings passed by the teammate tool. */
    deploy: async (acting: WorkbenchContext, app: string, input: unknown) => {
      calls.push([acting.ownerId, app, input]);
      return {};
    },
  } as unknown as ArtifactWorkbench;
  const tool = appTools(workbench, context).find(
    (tool) => tool.name === appToolNames.deploy,
  )!;
  const requests = ["api-key", "teammate-thread-reset", "everything-api"];
  for (const capabilities of [["everything-api"], ["api-key"], requests, []])
    await tool.execute(
      "call",
      { app: "app", capabilities } as never,
      undefined,
      undefined,
      undefined as never,
    );
  assert.deepEqual(calls, [
    ["owner", "app", { capabilities: ["everything-api"] }],
    ["owner", "app", { capabilities: ["api-key"] }],
    ["owner", "app", { capabilities: requests }],
    ["owner", "app", { capabilities: [] }],
  ]);
  for (const name of [
    "EVERYTHING_API_URL",
    "EVERYTHING_CLIENT_ID",
    "EVERYTHING_CLIENT_SECRET",
    "EVERYTHING_TOKEN_URL",
  ])
    assert.ok(tool.description.includes(name));
  assert.match(tool.description, /client_credentials/);
  assert.match(tool.description, /app owner/);
  assert.match(tool.description, /X-Api-Key/);
  assert.match(tool.description, /APP_API_KEY/);
  assert.match(tool.description, /revokes/);
  assert.match(tool.description, /teammate-thread-reset/);
  assert.match(
    tool.description,
    /Only when the user asks.+teammate-thread-reset.+everything-api/,
  );
  assert.match(
    tool.description,
    /repeatedly clear.+explicit confirmation each time/,
  );
  assert.doesNotMatch(
    tool.description + JSON.stringify(tool.parameters),
    /threadResetPermission|approv/i,
  );
  assert.match(tool.description, /Never retry a 409 automatically/);
  assert.match(JSON.stringify(tool.parameters), /teammate-thread-reset/);
  for (const capabilities of [
    null,
    "everything-api",
    ["teammate-thread-reset"],
    ["everything-api", "teammate-thread-reset", "teammate-thread-reset"],
    ["everything-api", "unknown"],
    ["api-key", "api-key"],
  ])
    assert.throws(() => tool.prepareArguments!({ app: "app", capabilities }), {
      code: "INVALID_APP_CAPABILITIES",
    });
});

test("deploy_app forwards named credentials, and list_credentials reports metadata only", async () => {
  const calls: unknown[] = [];
  const workbench = {
    deploy: async (_acting: WorkbenchContext, app: string, input: unknown) => {
      calls.push([app, input]);
      return {};
    },
    listCredentials: async (acting: WorkbenchContext) => {
      assert.equal(acting, context);
      return [
        {
          name: "slack-bot-token",
          description: "Slack bot",
          updatedAt: "2026-10-22T00:00:00.000Z",
          apps: [{ app: "bot", env: "SLACK_BOT_TOKEN", status: "applied" }],
        },
      ];
    },
  } as unknown as ArtifactWorkbench;
  const tools = appTools(workbench, context);
  const deploy = tools.find((tool) => tool.name === appToolNames.deploy)!;
  for (const credentials of [
    [{ name: "slack-bot-token", env: "SLACK_BOT_TOKEN" }],
    [],
  ])
    await deploy.execute(
      "call",
      { app: "bot", credentials } as never,
      undefined,
      undefined,
      undefined as never,
    );
  assert.deepEqual(calls, [
    [
      "bot",
      { credentials: [{ name: "slack-bot-token", env: "SLACK_BOT_TOKEN" }] },
    ],
    ["bot", { credentials: [] }],
  ]);
  assert.match(deploy.description, /list_credentials/);
  assert.match(deploy.description, /pass \[\] to remove them all/);
  assert.match(deploy.description, /KUBERNETES_/);
  const list = tools.find((tool) => tool.name === appToolNames.credentials)!;
  const result = await list.execute(
    "call",
    {} as never,
    undefined,
    undefined,
    undefined as never,
  );
  const reported = JSON.parse((result.content[0] as { text: string }).text);
  assert.equal(reported.credentials[0].name, "slack-bot-token");
  assert.match(list.description, /Values are never shown/);
  const prompt = mainAgentPrompt({
    id: agentId,
    name: "Ada",
    systemPrompt: "Help.",
  });
  assert.ok(prompt.includes(appToolNames.credentials));
  assert.match(prompt, /Keys page/);
});

test("tools act for the teammate and report results as text", async () => {
  const calls: unknown[] = [];
  const workbench = {
    /** Record the app reference and log options passed to the workbench. */
    logs: async (
      actingContext: WorkbenchContext,
      reference: string,
      choice: unknown,
    ) => {
      calls.push([actingContext.author.name, reference, choice]);
      return { text: "" };
    },
    /** Record build polling and cancellation options. */
    waitForBuild: async (
      _context: WorkbenchContext,
      _reference: string,
      number: number,
      waitSeconds: number,
      signal?: AbortSignal,
    ) => {
      calls.push([number, waitSeconds, signal?.aborted]);
      return { number, status: "running" };
    },
  } as unknown as ArtifactWorkbench;
  const tools = appTools(workbench, context);
  const logs = tools.find((tool) => tool.name === appToolNames.logs)!;
  const result = await logs.execute(
    "call",
    { app: "app" } as never,
    undefined,
    undefined,
    undefined as never,
  );
  assert.deepEqual(result.content, [
    { type: "text", text: "The app has no output yet." },
  ]);
  const build = tools.find((tool) => tool.name === appToolNames.getBuild)!;
  const signal = new AbortController().signal;
  const reported = await build.execute(
    "call",
    { app: "app", build: 2, waitSeconds: 30 } as never,
    signal,
    undefined,
    undefined as never,
  );
  assert.match(
    (reported.content[0] as { text: string }).text,
    /"status": "running"/,
  );
  assert.deepEqual(calls, [
    ["Ada", "app", { previous: false, lines: 200 }],
    [2, 30, false],
  ]);
});

test("the prompt explains shared apps and how to change one safely", () => {
  const prompt = mainAgentPrompt({
    id: agentId,
    name: "Ada",
    systemPrompt: "Help.",
  });
  for (const name of [
    appToolNames.list,
    appToolNames.checkout,
    appToolNames.publish,
  ])
    assert.ok(prompt.includes(name), name);
  assert.match(prompt, /basedOn/);
  assert.match(prompt, /## Apps/);
  assert.doesNotMatch(prompt, /artifact/i);
  assert.doesNotMatch(
    mainAgentPrompt(
      { id: agentId, name: "Ada", systemPrompt: "Help." },
      { id: "fork", parentId: "main" },
    ),
    /artifact/i,
  );
  assert.ok(
    prompt.includes(
      `your persistent files are at /workspace/${agentId}, which is also your home directory.`,
    ),
  );
  assert.ok(
    prompt.includes("/workspace/shared is shared with every teammate."),
  );
});

test("publish_app and build_app state the upload limits the app service enforces", () => {
  const tools = appTools({} as ArtifactWorkbench, context);
  const description = (name: string) =>
    tools.find((tool) => tool.name === name)!.description;
  assert.match(
    description(appToolNames.publish),
    /up to 5000 files, each up to 100 MiB and 1 GiB in all\./,
  );
  assert.match(
    description(appToolNames.build),
    /up to 5000 files after \.dockerignore, each up to 100 MiB and 1 GiB in all\./,
  );
});

test("checkout_app says it copies the live release by default and takes one selector at most", () => {
  const checkout = appTools({} as ArtifactWorkbench, context).find(
    (tool) => tool.name === appToolNames.checkout,
  )!;
  assert.match(
    checkout.description,
    /Without revision or build, this copies the live release/,
  );
  assert.match(
    checkout.description,
    /Pass at most one of them: revision for a static app, build for a dynamic app\./,
  );
  // The apps service refuses both; the schema keeps each optional.
  assert.deepEqual((checkout.parameters as { required?: string[] }).required, [
    "app",
    "directory",
  ]);
});

test("dynamic apps are told to serve routes from / and use BASE_PATH only for links", () => {
  const prompt = mainAgentPrompt({
    id: agentId,
    name: "Ada",
    systemPrompt: "Help.",
  });
  const tools = appTools({} as ArtifactWorkbench, context);
  const description = (name: string) =>
    tools.find((tool) => tool.name === name)!.description;
  for (const text of [
    prompt,
    description(appToolNames.build),
    description(appToolNames.deploy),
  ]) {
    assert.match(text, /serve routes from \//i);
    assert.match(text, /without (the app's \/slug|that) prefix/);
    assert.match(text, /BASE_PATH/);
    assert.doesNotMatch(text, /under (the )?BASE_PATH/);
  }
  for (const text of [prompt, description(appToolNames.build)])
    assert.match(text, /absolute links and asset URLs/);
});

test("view_app returns a teammate pass with quoted curl and Chromium commands", async () => {
  const calls: unknown[] = [];
  const host = "http://artifact.everything.svc.cluster.local:8080";
  const workbench = {
    /** Record which app and page the teammate opens. */
    view: async (
      actingContext: WorkbenchContext,
      reference: string,
      input: unknown,
    ) => {
      calls.push([actingContext.ownerId, reference, input]);
      return {
        visibility: "private",
        url: `${host}/site/it's/`,
        browserUrl: `${host}/_teammate-access?token=everything_view_secret`,
        token: "everything_view_secret",
        expiresAt: "2026-10-12T10:10:00.000Z",
      };
    },
  } as unknown as ArtifactWorkbench;
  const view = appTools(workbench, context).find(
    (tool) => tool.name === appToolNames.view,
  )!;
  const result = await view.execute(
    "call",
    { app: "site", path: "/it's/" } as never,
    undefined,
    undefined,
    undefined as never,
  );
  const reported = JSON.parse((result.content[0] as { text: string }).text);
  assert.deepEqual(calls, [["owner", "site", { path: "/it's/" }]]);
  assert.equal(reported.token, "everything_view_secret");
  assert.equal(
    reported.commands.fetch,
    `curl -sS -i -H 'Authorization: Bearer everything_view_secret' '${host}/site/it'\\''s/'`,
  );
  assert.equal(
    reported.commands.screenshot,
    `chromium --headless --no-sandbox --window-size=1280,800 --screenshot=/tmp/screenshot.png '${host}/_teammate-access?token=everything_view_secret'`,
  );
  assert.match(reported.commands.renderedHtml, /--dump-dom '/);
  assert.match(view.description, /share the app's own link instead/);
  assert.match(
    mainAgentPrompt({ id: agentId, name: "Ada", systemPrompt: "Help." }),
    new RegExp(`publish or deploy, open the app with ${appToolNames.view}`),
  );
});

test("view_app opens a public app on the public apps host with no pass in its commands", async () => {
  const url = "http://public-apps.everything.svc.cluster.local:8082/site/";
  const workbench = {
    /** A public app's view: its page on the public apps host. */
    view: async () => ({ visibility: "public", url }),
  } as unknown as ArtifactWorkbench;
  const view = appTools(workbench, context).find(
    (tool) => tool.name === appToolNames.view,
  )!;
  const result = await view.execute(
    "call",
    { app: "site" } as never,
    undefined,
    undefined,
    undefined as never,
  );
  const reported = JSON.parse((result.content[0] as { text: string }).text);
  assert.equal(reported.token, undefined);
  assert.equal(reported.commands.fetch, `curl -sS -i '${url}'`);
  assert.equal(
    reported.commands.screenshot,
    `chromium --headless --no-sandbox --window-size=1280,800 --screenshot=/tmp/screenshot.png '${url}'`,
  );
  assert.doesNotMatch(
    JSON.stringify(reported),
    /Authorization|_teammate-access/,
  );
  assert.match(view.description, /public apps host, which needs no pass/);
});
