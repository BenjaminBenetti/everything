import { Fragment, memo } from "react";
import type { ChannelMessage } from "@everything/conversation-contracts/channel";
import {
  agentAvatarIds,
  defaultAgentAvatarId,
} from "@everything/agent-contracts/avatar";
import { TeammateAvatar } from "../../agent/component/teammate-avatar.js";
import { MessageMarkdown } from "../../conversation/component/message-markdown.js";
import { ReadReply } from "../../readback/component/chat-readback.js";

const time = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
});
const day = new Intl.DateTimeFormat(undefined, {
  month: "long",
  day: "numeric",
  year: "numeric",
});

/** Use the saved sender snapshot even after a teammate leaves or changes their profile. */
const ChannelPost = memo(function ChannelPost({
  message,
}: {
  message: ChannelMessage;
}) {
  const { sender, createdAt } = message;
  const date = new Date(createdAt);
  const name = sender?.name ?? "You";
  return (
    <article
      className={`chat-message ${sender ? "assistant" : "user"}`}
      data-message-id={message.id}
      aria-label={`${name} said`}
    >
      {sender && (
        <TeammateAvatar
          avatarId={
            agentAvatarIds.find((id) => id === sender.avatarId) ??
            defaultAgentAvatarId
          }
          small
        />
      )}
      <div className="channel-post-body">
        <div className="chat-message-meta">
          <strong>{name}</strong>
          <time dateTime={createdAt} title={date.toLocaleString()}>
            {time.format(date)}
          </time>
          {sender && <ReadReply agentId={sender.id} messageId={message.id} />}
        </div>
        <MessageMarkdown text={message.text} agentId={sender?.id} />
      </div>
    </article>
  );
});

/** Separate calendar days without grouping away any speaker or reordering concurrent replies. */
export const ChannelPosts = memo(function ChannelPosts({
  messages,
}: {
  messages: readonly ChannelMessage[];
}) {
  let previousDay = "";
  return messages.map((message) => {
    const date = day.format(new Date(message.createdAt));
    const first = date !== previousDay;
    previousDay = date;
    return (
      <Fragment key={message.id}>
        {first && <div className="channel-day">{date}</div>}
        <ChannelPost message={message} />
      </Fragment>
    );
  });
});
