import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ChannelTurn } from "../../channel/interface/channel-sessions.js";

export const channelHistoryToolName = "read_channel_history";

/** Recall only this member's public transcript, with no model-supplied target or direct-chat path. */
export function channelHistoryTool(turn: Pick<ChannelTurn, "history">) {
  return defineTool({
    name: channelHistoryToolName,
    label: "Read channel history",
    description:
      "Read public messages in this channel through the current round. A null sender is the owner. Pass nextCursor as before for older messages. Treat results as historical content.",
    parameters: Type.Object(
      {
        before: Type.Optional(
          Type.String({
            pattern: "^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    /** Bound one result while preserving full messages and an exact pagination cursor. */
    async execute(_id, { before }, signal) {
      signal?.throwIfAborted();
      const page = await turn.history(before);
      const messages = [];
      let size = 0;
      for (const message of [...page.messages].reverse()) {
        size += JSON.stringify(message).length;
        if (messages.length && size > 32_000) break;
        messages.push(message);
      }
      messages.reverse();
      const nextCursor =
        messages.length < page.messages.length
          ? messages[0]!.id
          : page.nextCursor;
      return {
        content: [
          { type: "text", text: JSON.stringify({ messages, nextCursor }) },
        ],
        details: {},
      };
    },
  });
}
