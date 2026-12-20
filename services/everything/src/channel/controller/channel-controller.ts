import type { FastifyInstance } from "fastify";
import { subject } from "@everything/security/fastify";
import { channelLimits } from "@everything/conversation-contracts/channel";
import { Type } from "typebox";
import { noContentResponse } from "../../http/schema/http-response.js";
import {
  messageHistoryQuery,
  type MessageHistoryQuery,
} from "../../conversation/schema/message-request.js";
import type { ChannelOperations } from "../interface/channel-operations.js";
import {
  channelParams,
  type ChannelParams,
  createChannelBody,
  type CreateChannelBody,
  editChannelBody,
  type EditChannelBody,
  deleteChannelQuery,
  type DeleteChannelQuery,
  channelPostBody,
  type ChannelPostBody,
} from "../schema/channel-request.js";
import {
  channelResponse,
  channelSnapshotResponse,
} from "../schema/channel-response.js";

const browserOnly =
  "Only the signed-in owner in Everything can use this endpoint. App and teammate credentials are refused.";

/** Register the shared directory and message operations inside the browser-only scope. */
export async function channelController(
  app: FastifyInstance,
  channels: ChannelOperations,
): Promise<void> {
  app.get(
    "/channels",
    {
      schema: {
        summary: "List your channels",
        description: browserOnly,
        response: {
          200: Type.Object({ channels: Type.Array(channelResponse) }),
        },
      },
    },
    async (request) => ({ channels: await channels.list(subject(request)) }),
  );

  app.post<{ Body: CreateChannelBody }>(
    "/channels",
    {
      schema: {
        summary: "Create a channel",
        description: browserOnly,
        body: createChannelBody,
        response: { 201: channelResponse },
      },
    },
    async (request, reply) =>
      reply.code(201).send(
        await channels.create(subject(request), {
          ...request.body,
          followUpLimit:
            request.body.followUpLimit ?? channelLimits.defaultFollowUpLimit,
        }),
      ),
  );

  app.put<{ Params: ChannelParams; Body: EditChannelBody }>(
    "/channels/:channelId",
    {
      schema: {
        summary: "Change channel settings and stop ongoing replies",
        description: browserOnly,
        params: channelParams,
        body: editChannelBody,
        response: { 200: channelResponse },
      },
    },
    async (request) =>
      channels.update(
        { ownerId: subject(request), channelId: request.params.channelId },
        request.body.revision,
        request.body,
      ),
  );

  app.delete<{ Params: ChannelParams; Querystring: DeleteChannelQuery }>(
    "/channels/:channelId",
    {
      schema: {
        summary: "Delete a channel and its history",
        description: browserOnly,
        params: channelParams,
        querystring: deleteChannelQuery,
        response: { 204: noContentResponse },
      },
    },
    async (request, reply) => {
      await channels.delete(
        { ownerId: subject(request), channelId: request.params.channelId },
        request.query.revision,
      );
      return reply.code(204).send();
    },
  );

  app.get<{ Params: ChannelParams; Querystring: MessageHistoryQuery }>(
    "/channels/:channelId/messages",
    {
      schema: {
        summary: "Read public channel messages and current activity",
        description: browserOnly,
        params: channelParams,
        querystring: messageHistoryQuery,
        response: { 200: channelSnapshotResponse },
      },
    },
    async (request) =>
      channels.snapshot(
        { ownerId: subject(request), channelId: request.params.channelId },
        request.query.before,
      ),
  );

  app.post<{ Params: ChannelParams; Body: ChannelPostBody }>(
    "/channels/:channelId/messages",
    {
      schema: {
        summary: "Post to the channel and start a fresh reply budget",
        description: browserOnly,
        params: channelParams,
        body: channelPostBody,
        response: {
          202: Type.Object({ messageId: Type.String({ format: "uuid" }) }),
        },
      },
    },
    async (request, reply) => {
      const messageId = await channels.send(
        { ownerId: subject(request), channelId: request.params.channelId },
        request.body.text,
        request.body.revision,
      );
      return reply.code(202).send({ messageId });
    },
  );

  app.post<{ Params: ChannelParams }>(
    "/channels/:channelId/stop",
    {
      schema: {
        summary: "Stop further channel replies without changing history",
        description: browserOnly,
        params: channelParams,
        response: { 204: noContentResponse },
      },
    },
    async (request, reply) => {
      await channels.stop({
        ownerId: subject(request),
        channelId: request.params.channelId,
      });
      return reply.code(204).send();
    },
  );
}
