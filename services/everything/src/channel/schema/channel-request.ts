import { Type, type Static } from "typebox";
import { channelLimits } from "@everything/conversation-contracts/channel";
import { messageTextMaxLength } from "@everything/conversation-contracts";
import { nonBlankText } from "../../http/schema/text-schema.js";

const id = Type.String({ format: "uuid" });
const settings = {
  name: nonBlankText(channelLimits.nameLength),
  memberIds: Type.Array(id, { minItems: 1, uniqueItems: true }),
};
const followUpLimit = Type.Integer({
  minimum: 0,
  maximum: channelLimits.maxFollowUpLimit,
  description:
    "Extra passes after everyone gets a turn. Zero disables follow-ups.",
});

/** Only an opaque ID selects a channel. Ownership always comes from authentication. */
export const channelParams = Type.Object(
  { channelId: id },
  { additionalProperties: false },
);
export type ChannelParams = Static<typeof channelParams>;

/** An omitted follow-up budget starts at the shared default. */
export const createChannelBody = Type.Object(
  { ...settings, followUpLimit: Type.Optional(followUpLimit) },
  { additionalProperties: false },
);
export type CreateChannelBody = Static<typeof createChannelBody>;

/** Bind the replacement to the settings the owner saw. */
export const editChannelBody = Type.Object(
  { ...settings, followUpLimit, revision: id },
  { additionalProperties: false },
);
export type EditChannelBody = Static<typeof editChannelBody>;

/** A stale confirmation must not delete a renamed or reconfigured channel. */
export const deleteChannelQuery = Type.Object(
  { revision: id },
  { additionalProperties: false },
);
export type DeleteChannelQuery = Static<typeof deleteChannelQuery>;

/** The user cannot set a sender, target, role, session or attachment. */
export const channelPostBody = Type.Object(
  {
    text: nonBlankText(messageTextMaxLength),
    // A browser composing against a displayed roster can refuse delivery after a concurrent edit.
    revision: Type.Optional(id),
  },
  { additionalProperties: false },
);
export type ChannelPostBody = Static<typeof channelPostBody>;
