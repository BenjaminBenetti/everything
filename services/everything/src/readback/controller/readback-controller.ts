import type { FastifyInstance, FastifyReply } from "fastify";
import { subject } from "@everything/security/fastify";
import {
  agentParams,
  type AgentParams,
} from "../../agent/schema/agent-request.js";
import { noContentResponse } from "../../http/schema/http-response.js";
import type { ReadbackOperations } from "../interface/readback-operations.js";
import {
  listeningBody,
  listeningParams,
  noReadbackQuery,
  previewBody,
  readbackBody,
  settingBody,
  settingsResponse,
  voiceParams,
  voicesResponse,
  type ListeningBody,
  type ListeningParams,
  type PreviewBody,
  type ReadbackBody,
  type SettingBody,
  type VoiceParams,
} from "../schema/readback-request.js";

const browserOnly = { hide: true, querystring: noReadbackQuery };
const bodyLimit = 1024;
const limited = {
  rateLimit: {
    hook: "preHandler" as const,
    keyGenerator: subject,
    max: 30,
    timeWindow: "1 minute",
  },
};

/** An uploaded request can already be complete while the client is still waiting for audio. */
function disconnect(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  if (reply.raw.destroyed) controller.abort();
  else reply.raw.once("close", () => controller.abort());
  return controller.signal;
}

/** Mount only inside the authenticated browser scope. App API documentation excludes these routes. */
export async function readbackController(
  app: FastifyInstance,
  readback: ReadbackOperations,
): Promise<void> {
  app.addHook("onSend", async (_request, reply) => {
    reply.header("Cache-Control", "private, no-store");
  });

  // Reserve first. A late request from a closed tab cannot activate a listener by itself.
  app.post<{ Body: ListeningBody }>(
    "/listening",
    {
      config: limited,
      schema: {
        ...browserOnly,
        body: listeningBody,
        response: { 201: listeningParams },
      },
    },
    async (request, reply) => {
      const id = await readback.listening.reserve(
        subject(request),
        request.body,
      );
      return reply.code(201).send({ id });
    },
  );

  // Revocation is idempotent and always available, including after a rate-limited renewal.
  for (const method of ["PUT", "DELETE"] as const) {
    app.route<{ Params: ListeningParams }>({
      method,
      url: "/listening/:id",
      bodyLimit,
      ...(method === "PUT" ? { config: limited } : {}),
      schema: {
        ...browserOnly,
        params: listeningParams,
        response: { 204: noContentResponse },
      },
      async handler(request, reply) {
        if (request.body !== undefined) return reply.code(400).send();
        const ownerId = subject(request);
        if (method === "PUT")
          await readback.listening.renew(ownerId, request.params.id);
        else readback.listening.revoke(ownerId, request.params.id);
        return reply.code(204).send();
      },
    });
  }

  app.get(
    "/settings",
    {
      schema: { ...browserOnly, response: { 200: settingsResponse } },
    },
    async (request) => ({
      settings: await readback.settings(subject(request)),
    }),
  );

  app.put<{ Params: AgentParams; Body: SettingBody }>(
    "/settings/:agentId",
    {
      bodyLimit,
      config: limited,
      schema: {
        ...browserOnly,
        params: agentParams,
        body: settingBody,
        response: { 204: noContentResponse },
      },
    },
    async (request, reply) => {
      await readback.save(
        subject(request),
        request.params.agentId,
        request.body.revision,
        request.body.voice,
        disconnect(reply),
      );
      return reply.code(204).send();
    },
  );

  app.get<{ Params: VoiceParams }>(
    "/voices/:provider",
    {
      config: limited,
      exposeHeadRoute: false,
      schema: {
        ...browserOnly,
        params: voiceParams,
        response: { 200: voicesResponse },
      },
    },
    async (request, reply) => ({
      voices: await readback.voices(
        subject(request),
        request.params.provider,
        disconnect(reply),
      ),
    }),
  );

  app.post<{ Body: PreviewBody }>(
    "/preview",
    {
      bodyLimit,
      config: limited,
      schema: { ...browserOnly, body: previewBody },
    },
    async (request, reply) => {
      const audio = await readback.preview(
        subject(request),
        request.body,
        disconnect(reply),
      );
      return reply.type("audio/mpeg").send(audio);
    },
  );

  app.post<{ Body: ReadbackBody }>(
    "/messages",
    {
      bodyLimit,
      config: limited,
      schema: { ...browserOnly, body: readbackBody },
    },
    async (request, reply) => {
      const result = await readback.message(
        subject(request),
        request.body,
        disconnect(reply),
      );
      if (!result) return reply.code(204).send();
      return reply
        .header("X-Readback-Parts", result.parts)
        .type("audio/mpeg")
        .send(result.audio);
    },
  );
}
