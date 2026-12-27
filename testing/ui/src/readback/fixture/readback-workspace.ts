import { randomUUID } from "node:crypto";
import type { BrowserContext } from "@playwright/test";
import { channelWorkspace } from "../../channel/fixture/channel-workspace.js";
import { idle } from "../../conversation/fixture/teammate-activity.js";

const createdAt = "2026-12-01T10:00:00Z";
const catalog = [
  { id: "demo.custom-1", name: "Harbor", language: "English" },
  { id: "demo_2", name: "Willow", language: null },
];
type Provider = "grok" | "xai";
type Setting = ReturnType<typeof setting>;

/** A real MP3 bitstream with zero-length granules. The browser must decode and play it normally. */
function silentMp3(seconds: number) {
  const frame = Buffer.alloc(417);
  frame.set([0xff, 0xfb, 0x90, 0xc0]); // MPEG-1 Layer III mono, 128 kbit/s at 44.1 kHz.
  return Buffer.concat(
    Array.from({ length: Math.ceil((seconds * 44100) / 1152) }, () => frame),
  );
}

/** The same saved timestamp across the entire batch exercises ID-based ordering. */
export function reply(text: string, role: "assistant" | "user" = "assistant") {
  return { id: randomUUID(), createdAt, role, text, attachments: [] };
}

/** Distinct speaker revisions make a channel request's billing choice directly testable. */
export function setting(agentId: string, provider: Provider, index = 0) {
  const voice = catalog[index]!;
  return {
    agentId,
    provider,
    voiceId: voice.id,
    voiceName: voice.name,
    revision: randomUUID(),
    rewriteActions: false,
  };
}

/** Intercept the complete workspace API, including polling and the signed-in user's voice settings. */
export async function readbackWorkspace(context: BrowserContext) {
  const channels = await channelWorkspace(context);
  const state = {
    connections: ["grok", "xai"] as Provider[],
    settings: [] as Setting[],
    catalog: [] as string[],
    previews: [] as { provider: Provider; voiceId: string }[],
    reservations: [] as { id: string; target: unknown }[],
    renewals: [] as string[],
    revoked: [] as string[],
    active: null as string | null,
    activationHold: null as Promise<void> | null,
    activationFailed: false,
    sent: [] as { text: string; listening: string | null }[],
    played: [] as {
      messageId: string;
      agentId?: string;
      channelId?: string;
      part: number;
      revision: string;
    }[],
    profileWrites: 0,
    latestReads: 0,
    settingsFailed: false,
    settingsHold: null as Promise<void> | null,
    failure: "",
    hold: null as Promise<void> | null,
    seconds: 4,
    messages: [
      reply("Tell me about the trail.", "user"),
      reply("**Welcome** to the trail. *waves*"),
    ],
    older: [reply("An earlier reply.")],
    external: [] as string[],
  };
  await context.route(/^https?:\/\/(?!127\.0\.0\.1:\d+\/)/, (route) => {
    state.external.push(new URL(route.request().url()).hostname);
    return route.abort();
  });
  // The test never uses a real microphone. Playback still uses the browser's own Web Audio graph.
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "mediaDevices", {
      value: { getUserMedia: () => new Promise(() => {}) },
    });
  });
  const agents = ["Avery", "Blake"].map((name, index) => ({
    id: name.toLowerCase(),
    name,
    avatarId: index ? "avatar-26" : "avatar-03",
    createdAt,
    systemPrompt: "Help plan a trail walk.",
    inference: {
      provider: "anthropic",
      model: "fixture-claude",
      effort: "high",
      speed: "standard",
    },
  }));
  await context.route("**/v1/agents", (route) =>
    route.fulfill({ json: { agents } }),
  );
  await context.route("**/v1/agents/recent", (route) =>
    route.fulfill({ json: { agents } }),
  );
  await context.route("**/v1/agents/avery", (route) => {
    if (route.request().method() !== "GET") state.profileWrites++;
    return route.fulfill({ json: agents[0] });
  });
  await context.route("**/v1/agents/*/runtime", (route) =>
    route.fulfill({ json: { ...idle, status: "running", mainRunning: true } }),
  );
  await context.route("**/v1/agents/*/jobs", (route) =>
    route.fulfill({ json: { jobs: [] } }),
  );
  await context.route("**/v1/agents/*/attachments", (route) =>
    route.fulfill({ json: { attachments: [] } }),
  );
  const model = {
    id: "fixture-claude",
    name: "Claude",
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    effortSource: "catalog",
    speeds: ["standard"],
    contextWindow: 200000,
    contextSource: "provider",
  };
  await context.route("**/v1/agents/*/model-info", (route) =>
    route.fulfill({
      json: {
        selected: {
          provider: "anthropic",
          model: model.id,
          contextWindow: model.contextWindow,
          contextSource: model.contextSource,
          imageInput: true,
          imageSource: "provider",
        },
        applied: null,
        selectionError: false,
      },
    }),
  );
  await context.route("**/v1/voice/capabilities", (route) =>
    route.fulfill({
      json: {
        available: true,
        streaming: false,
        maxDurationMs: 30000,
        maxBytes: 1000000,
        mediaTypes: ["audio/webm"],
      },
    }),
  );
  await context.route(/\/v1\/agents\/avery\/messages(?:\?.*)?$/, (route) => {
    if (route.request().method() === "POST") {
      const { text } = route.request().postDataJSON();
      state.sent.push({ text, listening: state.active });
      const post = reply(text, "user");
      state.messages.push(post);
      return route.fulfill({
        status: 202,
        json: { messageId: post.id, runId: randomUUID() },
      });
    }
    const earlier = new URL(route.request().url()).searchParams.has("before");
    if (!earlier) state.latestReads++;
    return route.fulfill({
      json: {
        messages: earlier ? state.older : state.messages,
        nextCursor: earlier ? null : (state.messages[0]?.id ?? null),
      },
    });
  });
  await context.route("**/v1/providers", (route) =>
    route.fulfill({
      json: {
        providers: ["anthropic", ...state.connections].map((provider) => ({
          provider,
          configured: true,
          verifiedAt: createdAt,
          status: "verified",
          lastCheckedAt: createdAt,
          baseUrl: null,
          account: null,
          model: null,
          message: null,
        })),
      },
    }),
  );
  await context.route("**/v1/providers/anthropic/models", (route) =>
    route.fulfill({ json: { models: [model] } }),
  );
  await context.route("**/v1/readback/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.split("/").slice(3);
    if (path[0] === "listening") {
      if (request.method() === "POST") {
        const id = randomUUID();
        state.reservations.push({ id, target: request.postDataJSON() });
        return route.fulfill({ status: 201, json: { id } });
      }
      const id = path[1]!;
      if (request.method() === "DELETE") {
        state.revoked.push(id);
        if (state.active === id) state.active = null;
        return route.fulfill({ status: 204 });
      }
      if (request.method() !== "PUT") return route.fulfill({ status: 405 });
      state.renewals.push(id);
      if (state.activationHold) await state.activationHold;
      if (
        state.activationFailed ||
        state.revoked.includes(id) ||
        !state.reservations.some((item) => item.id === id)
      )
        return route.fulfill({
          status: 409,
          json: { code: "READBACK_CHANGED" },
        });
      state.active = id;
      return route.fulfill({ status: 204 });
    }
    if (path[0] === "settings") {
      if (request.method() === "GET") {
        if (state.settingsHold) await state.settingsHold;
        if (state.settingsFailed)
          return route.fulfill({ status: 503, json: { code: "UNAVAILABLE" } });
        return route.fulfill({ json: { settings: state.settings } });
      }
      const { voice, revision } = request.postDataJSON();
      const agentId = path[1]!;
      if (
        (state.settings.find((choice) => choice.agentId === agentId)
          ?.revision ?? null) !== revision
      )
        return route.fulfill({
          status: 409,
          json: { code: "READBACK_CHANGED" },
        });
      state.settings = state.settings.filter(
        (choice) => choice.agentId !== agentId,
      );
      if (voice)
        state.settings.push({
          ...voice,
          agentId,
          voiceName: catalog.find((item) => item.id === voice.voiceId)!.name,
          revision: randomUUID(),
        });
      return route.fulfill({ status: 204 });
    }
    if (path[0] === "voices") {
      state.catalog.push(path[1]!);
      return route.fulfill({ json: { voices: catalog } });
    }
    if (path[0] === "preview") state.previews.push(request.postDataJSON());
    else if (path[0] === "messages") state.played.push(request.postDataJSON());
    else return route.fulfill({ status: 404 });
    if (state.failure)
      return route.fulfill({
        status: 403,
        json: { code: state.failure, message: "HIDDEN UPSTREAM CONTENT" },
      });
    if (state.hold) await state.hold;
    return route.fulfill({
      contentType: "audio/mpeg",
      headers: {
        "X-Readback-Parts": "1",
        "Cache-Control": "private, no-store",
      },
      body: silentMp3(state.seconds),
    });
  });
  return { state, channels };
}
