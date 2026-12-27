import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, Hash, Settings2, Square } from "lucide-react";
import type { Agent } from "@everything/agent-contracts";
import type {
  Channel,
  ChannelActivity,
} from "@everything/conversation-contracts/channel";
import { Button, IconButton } from "@everything/ui/button";
import { MessageLog } from "../../conversation/component/message-log.js";
import { HttpRequestError } from "../../http/model/http-request-error.js";
import { accessDenied, useChannel } from "../hook/use-channels.js";
import type { ChannelClient } from "../interface/channel-client.js";
import { ChannelComposer } from "./channel-composer.js";
import { ChannelMembers, memberNames } from "./channel-members.js";
import { ChannelPosts } from "./channel-posts.js";
import {
  ChatReadback,
  ReadbackBar,
  ReadbackToggle,
} from "../../readback/component/chat-readback.js";
import { useReadback } from "../../readback/component/readback-provider.js";

/** Keep a compact activity indicator even when the keyboard covers part of the screen. */
function statusText({ status }: ChannelActivity): string {
  switch (status) {
    case "idle":
      return "Idle";
    case "running":
      return "Working";
    case "limit":
      return "Limit reached";
    case "stopped":
      return "Replies stopped";
  }
}

/** A fresh mount owns the draft, scroll position and mutations for just this channel. */
export function ChannelChat({
  client,
  id,
  team,
  onEdit,
}: {
  client: ChannelClient;
  id: string;
  team: ReadonlyMap<string, Agent>;
  onEdit: (channel: Channel) => void;
}) {
  const { snapshot, history, older, send, stop } = useChannel(client, id);
  const { player } = useReadback();
  const [draft, setDraft] = useState({ text: "", recipients: "" });
  const viewport = useRef<HTMLDivElement>(null);
  const missing =
    snapshot.error instanceof HttpRequestError &&
    [400, 404].includes(snapshot.error.status);
  const unavailable = missing || accessDenied(snapshot.error);
  const name = unavailable ? undefined : snapshot.data?.channel.name;
  useEffect(() => {
    if (name) document.title = `${name} · Channels · Everything`;
    return () => {
      document.title = "Channels · Everything";
    };
  }, [name]);
  if (snapshot.isPending)
    return (
      <p className="status-panel" role="status">
        Opening channel…
      </p>
    );
  if (!snapshot.data || unavailable)
    return (
      <div className="status-panel" role="alert">
        <h1>Channel unavailable</h1>
        <p>
          {missing
            ? "This channel may have been deleted."
            : "We couldn’t load your messages."}
        </p>
        {!missing && (
          <Button variant="light" onClick={() => void snapshot.refetch()}>
            Try again
          </Button>
        )}
        <Link to="/channels" className="text-link">
          Back to channels
        </Link>
      </div>
    );
  const { channel, activity } = snapshot.data;
  const messages = history?.messages ?? snapshot.data.messages;
  const running = activity.status === "running";
  const working = memberNames(activity.workingIds, team);
  const failed = memberNames(activity.failedIds, team);
  const empty = !channel.memberIds.length;
  // A poll can replace the roster before the next submission, even without a server conflict.
  const recipients = channel.memberIds.join(",");
  const changed = !!draft.text && !empty && draft.recipients !== recipients;
  const error =
    changed ||
    (send.error instanceof HttpRequestError &&
      send.error.code === "CHANNEL_CHANGED")
      ? "Channel settings changed. Check the teammates before sending your draft again."
      : send.isError
        ? "We couldn’t confirm your message. Check the channel before trying again."
        : stop.isError && running
          ? "We couldn’t stop replies. Try again."
          : snapshot.isError
            ? "We couldn’t refresh this channel. Reconnecting…"
            : older.isError
              ? "We couldn’t load earlier messages. Try again."
              : "";

  const chat = (
    <section className="channel-chat" aria-label={`Channel ${channel.name}`}>
      <header className="channel-head">
        <Link
          to="/channels"
          className="icon-button channel-back"
          aria-label="Back to channels"
        >
          <ArrowLeft aria-hidden="true" />
        </Link>
        <div className="channel-identity">
          <div className="channel-title">
            <Hash aria-hidden="true" />
            <h1 title={channel.name}>{channel.name}</h1>
            <span
              role="status"
              className="channel-state"
              data-status={activity.status}
            >
              {statusText(activity)}
            </span>
          </div>
          <ChannelMembers ids={channel.memberIds} team={team} />
        </div>
        <ReadbackToggle />
        <IconButton
          label="Channel settings"
          aria-haspopup="dialog"
          onClick={() => {
            player.stop();
            onEdit(channel);
          }}
        >
          <Settings2 aria-hidden="true" />
        </IconButton>
      </header>
      <MessageLog
        viewport={viewport}
        messages={messages}
        label={`Messages in ${channel.name}`}
        hasOlder={!!history?.nextCursor}
        loadingOlder={older.isPending}
        sentMessageId={send.data?.messageId}
        onOlder={() => older.mutateAsync(history!.nextCursor!)}
        posts={<ChannelPosts messages={messages} />}
      >
        {!messages.length && (
          <div className="chat-empty">
            <h2>Start the conversation</h2>
            <p>
              Send a message to everyone in this channel. Teammates can reply to
              you or each other, or stay silent.
            </p>
          </div>
        )}
      </MessageLog>
      <div className="chat-footer">
        {running && (
          <div className="channel-running">
            <div role="status">
              <strong>
                {activity.round === 0
                  ? "Initial turns"
                  : `Follow-up round ${activity.round} of ${channel.followUpLimit}`}
              </strong>
              <span title={working}>{working || "Preparing replies…"}</span>
            </div>
            <Button
              variant="light"
              disabled={stop.isPending}
              onClick={() => stop.mutate()}
            >
              <Square aria-hidden="true" />
              {stop.isPending ? "Stopping…" : "Stop replies"}
            </Button>
          </div>
        )}
        {activity.status === "limit" && (
          <p role="status" className="channel-notice">
            Follow-up limit reached. Send a message to start new turns.
          </p>
        )}
        {failed && (
          <p role="alert" className="channel-notice channel-failure">
            Couldn’t finish a turn for {failed}. Check their model settings or
            try again.
          </p>
        )}
        {error && (
          <p role="alert" className="channel-notice channel-failure">
            {error}
            {changed && (
              <>
                {" "}
                <button
                  className="text-link"
                  disabled={send.isPending}
                  onClick={() => {
                    send.reset();
                    setDraft({ ...draft, recipients });
                  }}
                >
                  Use current teammates
                </button>
              </>
            )}
          </p>
        )}
        {empty && (
          <p className="channel-notice">
            Add a teammate in channel settings to send messages.
          </p>
        )}
        <ReadbackBar />
        <ChannelComposer
          name={channel.name}
          disabled={empty}
          blocked={changed}
          sending={send.isPending}
          draft={draft.text}
          onChange={(text) =>
            setDraft({
              text,
              recipients: draft.text ? draft.recipients : recipients,
            })
          }
          onSend={async () => {
            stop.reset();
            await send.mutateAsync({ channel, text: draft.text.trim() });
            // Keep any further edits made while the request was in flight.
            setDraft((current) =>
              current === draft ? { text: "", recipients: "" } : current,
            );
          }}
        />
      </div>
    </section>
  );
  return (
    <ChatReadback
      scope={{
        channelId: id,
        revision: channel.revision,
        memberIds: channel.memberIds,
      }}
      page={
        snapshot.isSuccess && snapshot.isFetchedAfterMount
          ? snapshot.data.messages
          : undefined
      }
      refresh={async () => {
        const result = await snapshot.refetch({ throwOnError: true });
        return result.isSuccess ? result.data.messages : undefined;
      }}
    >
      {chat}
    </ChatReadback>
  );
}
