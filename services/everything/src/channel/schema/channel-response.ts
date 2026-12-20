import { Type } from "typebox";
import { messagePageSize } from "@everything/conversation-contracts";

const id = Type.String({ format: "uuid" });
const createdAt = Type.String({ format: "date-time" });

/** Explicit public projection, including a readable empty roster after teammate deletion. */
export const channelResponse = Type.Object({
  id,
  createdAt,
  revision: id,
  name: Type.String(),
  memberIds: Type.Array(id),
  followUpLimit: Type.Integer(),
});

/** Return only public posts and safe member activity for this channel. */
export const channelSnapshotResponse = Type.Object({
  channel: channelResponse,
  messages: Type.Array(
    Type.Object({
      id,
      createdAt,
      text: Type.String(),
      sender: Type.Union([
        Type.Object({ id, name: Type.String(), avatarId: Type.String() }),
        Type.Null(),
      ]),
    }),
    { maxItems: messagePageSize },
  ),
  nextCursor: Type.Union([id, Type.Null()]),
  activity: Type.Object({
    status: Type.Union([
      Type.Literal("idle"),
      Type.Literal("running"),
      Type.Literal("stopped"),
      Type.Literal("limit"),
    ]),
    round: Type.Integer({ minimum: 0 }),
    workingIds: Type.Array(id),
    failedIds: Type.Array(id),
  }),
});
