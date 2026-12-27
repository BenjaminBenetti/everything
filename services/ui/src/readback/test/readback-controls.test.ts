import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h, Fragment, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChatMessage } from "@everything/conversation-contracts";
import type { ChannelMessage } from "@everything/conversation-contracts/channel";
import { AgentDirectoryProvider } from "../../agent/component/agent-directory-provider.js";
import { HttpAgentDirectory } from "../../agent/adapter/http-agent-directory.js";
import { ChannelPosts } from "../../channel/component/channel-posts.js";
import { HttpAttachmentClient } from "../../conversation/adapter/http-attachment-client.js";
import { HttpConversationClient } from "../../conversation/adapter/http-conversation-client.js";
import { ConversationProvider } from "../../conversation/component/conversation-provider.js";
import { MessageHistory } from "../../conversation/component/message-history.js";
import { SessionProvider } from "../../session/component/session-provider.js";
import { ProviderConnectionsProvider } from "../../provider/component/provider-connections-context.js";
import { HttpProviderConnections } from "../../provider/adapter/http-provider-connections.js";
import { HttpReadbackClient } from "../adapter/http-readback-client.js";
import {
  ChatReadback,
  ReadbackBar,
  ReadbackToggle,
} from "../component/chat-readback.js";
import { ReadbackProvider } from "../component/readback-provider.js";
import { VoiceRow } from "../component/voice-dialog.js";

/** Render the real DM and channel markup with the same providers, without a network or media device. */
function render(posts: ReactNode, channel: boolean): string {
  const cache = new QueryClient();
  cache.setQueryData(
    ["readback", undefined, "settings"],
    [
      {
        agentId: "a",
        provider: "grok",
        voiceId: "fixture",
        voiceName: "Harbor",
        revision: "r",
        skipActions: true,
      },
    ],
  );
  cache.setQueryData(["providers", undefined], []);
  const unused = async (): Promise<never> =>
    assert.fail("Rendering a chat must not invoke a backend operation");
  const transport = { request: unused, download: unused, upload: unused };
  let tree: ReactNode = h(ChatReadback, {
    scope: channel
      ? { channelId: "channel", revision: "r", memberIds: ["a", "b"] }
      : { agentId: "a" },
    page: [],
    refresh: unused,
    children: h(
      Fragment,
      null,
      h(ReadbackToggle),
      posts,
      h(ReadbackBar),
      h(VoiceRow, {
        agentId: "a",
        onOpen: unused,
        disabled: false,
        focus: false,
      }),
    ),
  });
  tree = h(ReadbackProvider, {
    client: new HttpReadbackClient(transport),
    children: tree,
  });
  tree = h(ConversationProvider, {
    client: new HttpConversationClient(transport),
    attachments: new HttpAttachmentClient(transport),
    children: tree,
  });
  tree = h(AgentDirectoryProvider, {
    directory: new HttpAgentDirectory(transport),
    children: tree,
  });
  tree = h(ProviderConnectionsProvider, {
    connections: new HttpProviderConnections(transport),
    children: tree,
  });
  tree = h(SessionProvider, {
    session: { initialize: unused, signIn: unused, signOut: unused },
    children: tree,
  });
  return renderToStaticMarkup(
    h(MemoryRouter, null, h(QueryClientProvider, { client: cache }, tree)),
  );
}

test("initial DM and channel DOM offer quiet speaker controls only on teammate posts and preserve visible Markdown", () => {
  const createdAt = "2026-12-01T12:00:00Z";
  const shared = { createdAt, text: "**Hello** *waves*", attachments: [] };
  const messages: ChatMessage[] = [
    { ...shared, id: "user", role: "user" },
    { ...shared, id: "a", role: "assistant" },
  ];
  const direct = render(
    h(MessageHistory, {
      agentId: "a",
      name: "Avery",
      targetMessageId: undefined,
      readEnabled: true,
      messages,
      latestMessages: messages,
      hasOlder: false,
      loadingOlder: false,
      sentMessageId: undefined,
      typing: false,
      onOlder: async () => {},
    }),
    false,
  );
  const posts: ChannelMessage[] = [
    { ...shared, id: "user", sender: null },
    ...["a", "b"].map((id) => ({
      ...shared,
      id,
      sender: { id, name: id, avatarId: "avatar-01" },
    })),
  ];
  const channel = render(h(ChannelPosts, { messages: posts }), true);
  for (const [html, count] of [
    [direct, 1],
    [channel, 2],
  ] as const) {
    assert.match(html, /aria-label="Read new replies aloud with Grok"/);
    assert.match(html, /aria-pressed="false"/);
    assert.match(html, /Harbor · Grok sign-in/);
    assert.match(html, /<strong>Hello<\/strong> <em>waves<\/em>/);
    assert.equal(
      html.match(/aria-label="Read this reply aloud with Grok"/g)?.length,
      count,
    );
    assert.doesNotMatch(
      html.match(/<article[^>]*data-message-id="user".*?<\/article>/s)![0],
      /readback-reply/,
    );
    assert.doesNotMatch(
      html,
      /Reply playback|<audio|api\.x\.ai|api\.grok\.com/,
    );
  }
  assert.match(direct, /data-read-message="a"/);
  assert.doesNotMatch(channel, /data-read-message/);
});
