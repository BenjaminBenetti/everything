import type {
  Channel,
  ChannelSettings,
  ChannelSnapshot,
} from "@everything/conversation-contracts/channel";
import type { JsonTransport } from "../../http/interface/json-transport.js";
import type { ChannelClient } from "../interface/channel-client.js";

const directory = "/v1/channels";

/** Keep the channel ID in one path segment. */
function path(id: string): string {
  return `${directory}/${encodeURIComponent(id)}`;
}

/** Map the channel operations to the browser-only API. */
export class HttpChannelClient implements ChannelClient {
  // ===========================================
  // Construction
  // ===========================================

  /** Share cookie, cache and error handling with the other workspace pages. */
  constructor(private readonly transport: JsonTransport) {}

  // ===========================================
  // Settings
  // ===========================================

  /** List all the owner's channels. */
  async list(signal?: AbortSignal): Promise<readonly Channel[]> {
    const result = await this.transport.request<{ channels: Channel[] }>(
      directory,
      signal ? { signal } : {},
    );
    return result.channels;
  }

  /** Save the new channel before navigating to it. */
  create(settings: ChannelSettings): Promise<Channel> {
    return this.transport.request(directory, {
      method: "POST",
      body: JSON.stringify(settings),
    });
  }

  /** Check the open settings version on every edit. */
  update(channel: Channel, settings: ChannelSettings): Promise<Channel> {
    return this.transport.request(path(channel.id), {
      method: "PUT",
      body: JSON.stringify({ ...settings, revision: channel.revision }),
    });
  }

  /** Bind confirmation to the channel and revision on display. */
  delete(channel: Channel): Promise<void> {
    return this.transport.request(
      `${path(channel.id)}?${new URLSearchParams({ revision: channel.revision })}`,
      { method: "DELETE" },
    );
  }

  // ===========================================
  // Conversation
  // ===========================================

  /** Load a chronological page and its channel's current activity. */
  read(
    id: string,
    before?: string,
    signal?: AbortSignal,
  ): Promise<ChannelSnapshot> {
    const query = before ? `?${new URLSearchParams({ before })}` : "";
    return this.transport.request(
      `${path(id)}/messages${query}`,
      signal ? { signal } : {},
    );
  }

  /** Guard against sending to a different roster. The server supplies attribution. */
  send(channel: Channel, text: string): Promise<{ messageId: string }> {
    return this.transport.request(`${path(channel.id)}/messages`, {
      method: "POST",
      body: JSON.stringify({ text, revision: channel.revision }),
    });
  }

  /** Stop the open channel only. */
  stop(id: string): Promise<void> {
    return this.transport.request(`${path(id)}/stop`, { method: "POST" });
  }
}
