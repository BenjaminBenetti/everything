import type { FastifyInstance, FastifyRequest } from "fastify";
import { subject } from "@everything/security/fastify";
import { noContentResponse } from "../../http/schema/http-response.js";
import {
  agentParams,
  type AgentParams,
} from "../../agent/schema/agent-request.js";
import type { ConversationOperations } from "../interface/conversation-operations.js";
import {
  messagePageResponse,
  messageReceiptResponse,
  runtimeStatusResponse,
} from "../schema/message-response.js";
import {
  sendMessageBody,
  messageHistoryQuery,
  resetMainThreadBody,
  type MessageHistoryQuery,
  type ResetMainThreadBody,
  type SendMessageBody,
} from "../schema/message-request.js";

/** Register visible-message and interruption endpoints independently of agent definitions. */
export async function conversationController(
  app: FastifyInstance,
  conversations: ConversationOperations,
  requireResetAccess: (request: FastifyRequest) => void | Promise<void>,
): Promise<void> {
  app.get<{ Params: AgentParams; Querystring: MessageHistoryQuery }>(
    "/agents/:agentId/messages",
    {
      schema: {
        summary: "Read the teammate's ongoing conversation",
        description:
          "Returns the latest 100 visible messages chronologically. Pass nextCursor as before for the preceding page; inaccessible cursors return an empty page.",
        params: agentParams,
        querystring: messageHistoryQuery,
        response: { 200: messagePageResponse },
      },
    },
    async (request) =>
      conversations.list(
        subject(request),
        request.params.agentId,
        request.query.before,
      ),
  );

  app.post<{ Params: AgentParams; Body: SendMessageBody }>(
    "/agents/:agentId/messages",
    {
      schema: {
        summary: "Send a visible user message",
        description:
          "Persists the message with any attachments, interrupts the active main turn, and starts a new turn. Send text, attachmentIds from completed uploads, or both. The teammate receives each attachment's workspace path and size, never its contents, and reads files with its tools when needed. Background subagents keep running. Returns before inference completes.",
        params: agentParams,
        body: sendMessageBody,
        response: { 202: messageReceiptResponse },
      },
    },
    async (request, reply) =>
      reply
        .code(202)
        .send(
          await conversations.send(
            subject(request),
            request.params.agentId,
            request.body,
          ),
        ),
  );

  app.post<{ Params: AgentParams; Body: ResetMainThreadBody }>(
    "/agents/:agentId/messages/reset",
    {
      schema: {
        summary: "Reset a teammate's main thread",
        description:
          "Clears the teammate’s main chat and model context. Settings, files, jobs, channels and private sessions stay in place. Accepts the signed-in owner from Everything’s own origin or the verified backend of that owner’s running app deployed with both everything-api and teammate-thread-reset. The backend can repeatedly clear the main thread of any of the owner’s teammates. The app controls confirmation. GET the latest messages, ask the user to confirm, then pass the reviewed last message ID as lastMessageId, or null for an empty chat. A denied app gets 403 APP_THREAD_RESET_FORBIDDEN. A busy teammate or changed history returns 409. Review the chat and confirm again instead of retrying automatically.",
        security: [{ browserSession: [] }, { bearerAuth: [] }],
        params: agentParams,
        body: resetMainThreadBody,
        response: { 204: noContentResponse },
      },
      onRequest: async (request) => requireResetAccess(request),
    },
    async (request, reply) => {
      await conversations.reset(
        subject(request),
        request.params.agentId,
        request.body.lastMessageId,
      );
      return reply.code(204).send();
    },
  );

  app.get<{ Params: AgentParams }>(
    "/agents/:agentId/runtime",
    {
      schema: {
        summary: "Read the teammate's runtime status",
        params: agentParams,
        response: { 200: runtimeStatusResponse },
      },
    },
    async (request) =>
      conversations.status(subject(request), request.params.agentId),
  );

  app.post<{ Params: AgentParams }>(
    "/agents/:agentId/interrupt",
    {
      schema: {
        summary: "Stop the teammate and its background work",
        description:
          "Cancels generation and compaction, stops all private subagents, and clears queued work. Retained histories remain; temporary wakeup sessions are deleted.",
        params: agentParams,
        response: { 200: runtimeStatusResponse },
      },
    },
    async (request) => {
      await conversations.interrupt(subject(request), request.params.agentId);
      return conversations.status(subject(request), request.params.agentId);
    },
  );
}
