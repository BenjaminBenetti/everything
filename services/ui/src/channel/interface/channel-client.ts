import type {
  Channel,
  ChannelSettings,
  ChannelSnapshot,
} from "@everything/conversation-contracts/channel";

/** A signed-in owner's shared channels, separate from the teammate chat API. */
export interface ChannelClient {
  /** Return the complete directory without any private working history. */
  list(signal?: AbortSignal): Promise<readonly Channel[]>;
  /** Create one channel and place the selected teammates in it. */
  create(settings: ChannelSettings): Promise<Channel>;
  /** Replace only the settings version the owner opened. */
  update(channel: Channel, settings: ChannelSettings): Promise<Channel>;
  /** Delete only the channel version the owner confirmed. */
  delete(channel: Channel): Promise<void>;
  /** Read the latest public posts and activity, or one earlier page. */
  read(
    id: string,
    before?: string,
    signal?: AbortSignal,
  ): Promise<ChannelSnapshot>;
  /** Send only to the channel and settings revision the owner saw. */
  send(channel: Channel, text: string): Promise<{ messageId: string }>;
  /** Cancel automatic replies while retaining all saved messages. */
  stop(id: string): Promise<void>;
}
