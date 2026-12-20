import type {
  Channel,
  ChannelSettings,
  ChannelSnapshot,
} from "@everything/conversation-contracts/channel";
import type { ChannelScope } from "../model/channel.js";

/** Operations exclusively available to the signed-in owner in Everything. */
export interface ChannelOperations {
  /** Return the complete directory. */
  list(ownerId: string): Promise<readonly Channel[]>;
  /** Create an independent shared conversation. */
  create(ownerId: string, settings: ChannelSettings): Promise<Channel>;
  /** Replace the settings the owner reviewed. */
  update(
    scope: ChannelScope,
    revision: string,
    settings: ChannelSettings,
  ): Promise<Channel>;
  /** Read settings, activity and a page of public messages. */
  snapshot(scope: ChannelScope, before?: string): Promise<ChannelSnapshot>;
  /** Publish against the displayed settings and start a fresh reply budget. */
  send(scope: ChannelScope, text: string, revision?: string): Promise<string>;
  /** End outstanding work without changing history. */
  stop(scope: ChannelScope): Promise<void>;
  /** Delete one channel, including its public and private histories. */
  delete(scope: ChannelScope, revision: string): Promise<void>;
  /** Once ordinary admission is parked, settle all detached channel turns. */
  drain(): Promise<void>;
}
