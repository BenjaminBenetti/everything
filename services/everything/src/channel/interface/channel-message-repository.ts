import type { ChannelMessagePage } from "@everything/conversation-contracts/channel";
import type { Repository } from "@everything/persistence/repository";
import type {
  ChannelScope,
  MemberScope,
  PublishedMessage,
} from "../model/channel.js";

/** All reads for a round share the same inclusive upper bound. */
export interface ChannelWindow {
  readonly through: string;
  readonly after?: string;
  readonly before?: string;
}

/** One ordered public log, with separate access for the owner and a current member. */
export interface ChannelMessageRepository extends Repository<
  PublishedMessage,
  ChannelScope
> {
  /** Append a user post only while the channel has members. */
  post(scope: ChannelScope, text: string): Promise<PublishedMessage>;
  /** Recheck membership and snapshot the verified speaker in the delivery transaction. */
  deliver(scope: MemberScope, text: string): Promise<PublishedMessage>;
  /** Read the owner's chronological page. */
  page(scope: ChannelScope, before?: string): Promise<ChannelMessagePage>;
  /** Read only public messages in this member's channel and round. */
  history(
    scope: MemberScope,
    window: ChannelWindow,
  ): Promise<ChannelMessagePage>;
}

/** The runtime has no ability to update or remove a published message. */
export type ChannelMessageStore = Pick<
  ChannelMessageRepository,
  "post" | "deliver" | "page" | "history"
>;
