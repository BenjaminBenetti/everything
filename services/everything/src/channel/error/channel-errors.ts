import { ApplicationError } from "@everything/errors";
import { channelLimits } from "@everything/conversation-contracts/channel";

/** Hide the existence of a channel outside the caller's workspace. */
export class ChannelNotFoundError extends ApplicationError {
  /** Treat inaccessible and missing IDs alike. */
  constructor() {
    super(404, "CHANNEL_NOT_FOUND", "Channel not found.");
  }
}

/** Refuse an invalid name, member list or follow-up budget. */
export class ChannelSettingsError extends ApplicationError {
  /** Describe the settings the owner can change. */
  constructor() {
    super(
      400,
      "CHANNEL_SETTINGS_INVALID",
      `Name the channel, choose at least one teammate and set a whole number of follow-up rounds from 0 to ${channelLimits.maxFollowUpLimit}.`,
    );
  }
}

/** A channel must have a current member before it can receive new messages. */
export class ChannelEmptyError extends ApplicationError {
  /** Preserve the history when the last teammate was deleted. */
  constructor() {
    super(
      409,
      "CHANNEL_EMPTY",
      "Add a teammate in channel settings before sending a message.",
    );
  }
}

/** Do not silently overwrite another tab's changes. */
export class ChannelChangedError extends ApplicationError {
  /** Ask the owner to start from the current settings. */
  constructor() {
    super(
      409,
      "CHANNEL_CHANGED",
      "Channel settings changed. Reopen settings to review them and try again.",
    );
  }
}

/** Reject an invalid visible message regardless of who sent it. */
export class ChannelTextError extends ApplicationError {
  /** Request a nonempty message. */
  constructor() {
    super(
      400,
      "CHANNEL_TEXT_INVALID",
      "Enter a valid message to send to this channel.",
    );
  }
}
