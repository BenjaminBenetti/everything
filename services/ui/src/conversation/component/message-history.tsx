import { useRef } from "react";
import type { ChatMessage } from "@everything/conversation-contracts";
import { MessageLog } from "./message-log.js";
import { MessageMarkdown } from "./message-markdown.js";
import { MessageAttachments } from "./message-attachments.js";
import { useMessageReads } from "../hook/use-message-reads.js";
import { ReadReply } from "../../readback/component/chat-readback.js";

/**
 * Render saved Markdown messages, with typing bubbles while the teammate writes a message, and
 * preserve reading position when older history is prepended or the composer changes size.
 */
export function MessageHistory({
  agentId,
  name,
  targetMessageId,
  readEnabled,
  messages,
  latestMessages,
  hasOlder,
  loadingOlder,
  sentMessageId,
  typing,
  onOlder,
}: {
  agentId: string;
  name: string;
  targetMessageId: string | undefined;
  readEnabled: boolean;
  messages: readonly ChatMessage[];
  latestMessages: readonly ChatMessage[] | undefined;
  hasOlder: boolean;
  loadingOlder: boolean;
  sentMessageId: string | undefined;
  typing: boolean;
  onOlder: () => Promise<unknown>;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const readsFailed = useMessageReads(
    agentId,
    viewport,
    messages,
    latestMessages,
    readEnabled,
  );

  return (
    <MessageLog
      viewport={viewport}
      messages={messages}
      label={`Conversation with ${name}`}
      hasOlder={hasOlder}
      loadingOlder={loadingOlder}
      sentMessageId={sentMessageId}
      onOlder={onOlder}
      targetMessageId={targetMessageId}
      typing={typing}
      posts={messages.map((message) => (
        <article
          className={`chat-message ${message.role} ${message.id === targetMessageId ? "update-target" : ""}`}
          key={message.id}
          data-message-id={message.id}
          data-read-message={
            message.role === "assistant" ? message.id : undefined
          }
          aria-label={`${message.role === "user" ? "You" : name} said`}
        >
          <div className="chat-message-meta">
            <strong>{message.role === "user" ? "You" : name}</strong>
            <time
              dateTime={message.createdAt}
              title={new Date(message.createdAt).toLocaleString()}
            >
              {new Date(message.createdAt).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
              })}
            </time>
            {message.role === "assistant" && !!message.text.trim() && (
              <ReadReply agentId={agentId} messageId={message.id} />
            )}
          </div>
          {message.text && (
            <MessageMarkdown
              text={message.text}
              agentId={message.role === "assistant" ? agentId : undefined}
            />
          )}
          <MessageAttachments
            agentId={agentId}
            attachments={message.attachments ?? []}
          />
        </article>
      ))}
    >
      {/* The live region stays mounted so screen readers announce typing when it starts. */}
      <div className="chat-typing" role="status">
        {typing && (
          <>
            <span className="sr-only">{name} is typing</span>
            <span className="chat-typing-bubble" aria-hidden="true">
              <span />
              <span />
              <span />
            </span>
          </>
        )}
      </div>
      {!messages.length && (
        <div className="chat-empty">
          <h2>Talk with {name}</h2>
          <p>Ask a question or share what you’re working on</p>
        </div>
      )}
      {readsFailed && (
        <p role="status">
          Read status couldn’t be saved. Retrying when connected…
        </p>
      )}
    </MessageLog>
  );
}
