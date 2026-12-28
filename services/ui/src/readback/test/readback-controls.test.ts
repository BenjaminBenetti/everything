import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement as h, Fragment, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChatMessage } from "@everything/conversation-contracts";
import type { ChannelMessage } from "@everything/conversation-contracts/channel";
import type { ProviderConnection } from "@everything/provider-contracts";
import { AgentDirectoryProvider } from "../../agent/component/agent-directory-provider.js";
import { HttpAgentDirectory } from "../../agent/adapter/http-agent-directory.js";
import { InferenceFields } from "../../agent/component/inference-fields.js";
import { inferenceDraft } from "../../agent/model/inference-draft.js";
import { ChannelComposer } from "../../channel/component/channel-composer.js";
import { ChannelPosts } from "../../channel/component/channel-posts.js";
import { HttpAttachmentClient } from "../../conversation/adapter/http-attachment-client.js";
import { HttpConversationClient } from "../../conversation/adapter/http-conversation-client.js";
import { ConversationProvider } from "../../conversation/component/conversation-provider.js";
import { MessageComposer } from "../../conversation/component/message-composer.js";
import { MessageHistory } from "../../conversation/component/message-history.js";
import { SessionProvider } from "../../session/component/session-provider.js";
import { ProviderConnectionsProvider } from "../../provider/component/provider-connections-context.js";
import { HttpProviderConnections } from "../../provider/adapter/http-provider-connections.js";
import { HttpVoiceClient } from "../../voice/adapter/http-voice-client.js";
import { VoiceProvider } from "../../voice/component/voice-provider.js";
import { HttpReadbackClient } from "../adapter/http-readback-client.js";
import { ReadbackProvider } from "../component/readback-provider.js";
import { VoiceRow } from "../component/voice-dialog.js";
import { readbackConnectionLabel } from "../model/readback-notice.js";

const plan: ProviderConnection = {
  provider: "grok",
  configured: true,
  verifiedAt: "2026-12-01",
  status: "verified",
  baseUrl: null,
  account: null,
  model: null,
  lastCheckedAt: null,
  message: null,
};

/** Render the real DM and channel markup with the same providers, without a network or media device. */
function render(content: ReactNode): string {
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
        rewriteActions: false,
      },
    ],
  );
  cache.setQueryData(["providers", undefined], [plan]);
  cache.setQueryData(["voice", undefined, "capabilities"], { available: true });
  const unused = (): never =>
    assert.fail(
      "Rendering a chat must not invoke a backend operation or microphone",
    );
  const transport = { request: unused, download: unused, upload: unused };
  let tree: ReactNode = h(VoiceProvider, {
    client: new HttpVoiceClient(transport),
    media: {
      blocker: "unsupported",
      isTypeSupported: unused,
      getUserMedia: unused,
      createRecorder: unused,
    },
    capture: {
      blocker: "unsupported",
      getUserMedia: unused,
      createGraph: unused,
    },
    children: content,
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

test("each composer owns one idle toggle and leaves saved posts free of playback controls", () => {
  const createdAt = "2026-12-01T12:00:00Z";
  const shared = { createdAt, text: "**Hello** *waves*", attachments: [] };
  const messages: ChatMessage[] = [
    { ...shared, id: "user", role: "user" },
    { ...shared, id: "a", role: "assistant" },
  ];
  const direct = render(
    h(
      Fragment,
      null,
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
      h(MessageComposer, {
        agentId: "a",
        name: "Avery",
        disabled: false,
        sending: false,
        onSend: async () => {},
        readback: {
          scope: { agentId: "a" },
          page: messages,
          refresh: async () => messages,
        },
      }),
    ),
  );
  const posts: ChannelMessage[] = [
    { ...shared, id: "user", sender: null },
    ...["a", "b"].map((id) => ({
      ...shared,
      id,
      sender: { id, name: id, avatarId: "avatar-01" },
    })),
  ];
  const channel = render(
    h(
      Fragment,
      null,
      h(ChannelPosts, { messages: posts }),
      h(ChannelComposer, {
        name: "Trail plans",
        disabled: false,
        blocked: false,
        sending: false,
        draft: "",
        onChange: () => {},
        onSend: async () => {},
        readback: {
          scope: { channelId: "channel", revision: "r", memberIds: ["a", "b"] },
          page: posts,
          refresh: async () => posts,
        },
      }),
    ),
  );
  for (const html of [direct, channel]) {
    assert.match(html, /<strong>Hello<\/strong> <em>waves<\/em>/);
    assert.equal(html.match(/class="icon-button readback-toggle"/g)?.length, 1);
    const actions = html.split('class="chat-composer-actions"')[1]!;
    assert.match(
      actions,
      /type="button" aria-label="Read new replies aloud with Grok"[^>]*aria-pressed="false"/,
    );
    assert.match(actions, /class="sr-only readback-status" role="status"/);
    assert.match(actions, /remembers your choice for this chat.*API charges/);
    assert.match(actions, /type="submit"[^>]*aria-label="Send message"/);
    assert.doesNotMatch(
      html,
      /Read this reply|Reply playback|Pause playback|Resume playback|Skip reply|Voice settings|<audio|api\.x\.ai|api\.grok\.com/,
    );
  }
  assert.match(
    direct,
    /Attach files.*readback-toggle.*voice-button.*Send message/,
  );
  assert.match(direct, /Uses Grok plan/);
  assert.match(direct, /data-read-message="a"/);
  assert.match(channel, /Only teammates with a voice/);
  assert.doesNotMatch(channel, /data-read-message|Attach files|voice-button/);
});

test("Voice confirms only the selected, currently verified connection", () => {
  const api = { ...plan, provider: "xai" } as const;
  assert.equal(
    readbackConnectionLabel("grok", [plan]),
    "Grok plan · Connected",
  );
  assert.equal(
    readbackConnectionLabel("xai", [plan, api]),
    "Grok API · xAI key · Connected",
  );
  for (const verifiedAt of [null, plan.verifiedAt]) {
    const pending = { ...plan, status: "unverified", verifiedAt } as const;
    assert.equal(
      readbackConnectionLabel("grok", [api, pending]),
      "Grok plan · Check needed",
    );
  }
  for (const unavailable of [
    [api],
    [api, { ...plan, status: "error" }],
    [api, { ...plan, status: "disconnected" }],
    [api, { ...plan, verifiedAt: null }],
  ] as const) {
    assert.equal(
      readbackConnectionLabel("grok", unavailable),
      "Grok plan · unavailable",
    );
  }
});

test("returning from Voice opens the model disclosure with a separate non-submit control", () => {
  const html = render(
    h(
      InferenceFields,
      {
        value: inferenceDraft(null),
        saved: null,
        disabled: false,
        initiallyOpen: true,
        onChange: () => {},
        onValidityChange: () => {},
      },
      h(VoiceRow, {
        agentId: "a",
        onOpen: () => {},
        disabled: false,
        focus: true,
      }),
    ),
  );
  assert.match(
    html,
    /<details[^>]*open=""[^>]*>.*<fieldset[^>]*aria-label="Model settings".*<button type="button"[^>]*readback-row[^>]*autofocus=""[^>]*>.*Harbor · Grok plan.*<\/fieldset>.*<\/details>/i,
  );
});
