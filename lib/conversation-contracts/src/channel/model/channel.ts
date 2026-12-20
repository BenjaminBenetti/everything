/** The first turn for every member is always separate from the follow-up budget. */
export const channelLimits = {
  nameLength: 80,
  defaultFollowUpLimit: 128,
  maxFollowUpLimit: 512,
} as const;

/** Owner-selected settings. Members take part in the order supplied. */
export interface ChannelSettings {
  readonly name: string;
  readonly memberIds: readonly string[];
  readonly followUpLimit: number;
}

/** A shared conversation, independent of each teammate's direct chat. */
export interface Channel extends ChannelSettings {
  readonly id: string;
  readonly createdAt: string;
  /** A settings edit must still match the version the owner opened. */
  readonly revision: string;
}

/** Attribution at publication time survives a rename, removal or teammate deletion. */
export interface ChannelSender {
  readonly id: string;
  readonly name: string;
  readonly avatarId: string;
}

/** Only the owner writes with a null sender. */
export interface ChannelMessage {
  readonly id: string;
  readonly createdAt: string;
  readonly sender: ChannelSender | null;
  readonly text: string;
}

/** An opaque, channel-scoped cursor loads earlier messages. */
export interface ChannelMessagePage {
  readonly messages: readonly ChannelMessage[];
  readonly nextCursor: string | null;
}

/** Activity belongs to this channel only. Round zero is the initial pass. */
export interface ChannelActivity {
  readonly status: "running" | "idle" | "stopped" | "limit";
  readonly round: number;
  readonly workingIds: readonly string[];
  readonly failedIds: readonly string[];
}

/** Public state for an open channel, without private sessions or model output. */
export interface ChannelSnapshot extends ChannelMessagePage {
  readonly channel: Channel;
  readonly activity: ChannelActivity;
}
