import type {
  MessagePage,
  MessageReceipt,
  RuntimeStatus,
} from "@everything/conversation-contracts";
import type { JsonTransport } from "../../http/interface/json-transport.js";
import type {
  ConversationClient,
  MessageInput,
} from "../interface/conversation-client.js";
import { HttpRequestError } from "../../http/model/http-request-error.js";

/** Map the conversation interface to authenticated teammate-scoped endpoints. */
export class HttpConversationClient implements ConversationClient {
  // ===========================================
  // Construction
  // ===========================================

  /** Share the application's cookie and error handling policy. */
  constructor(private readonly transport: JsonTransport) {}

  // ===========================================
  // Operations
  // ===========================================

  /** Retry-safe receipt for exact messages, never a cursor covering unseen gaps. */
  read(agentId: string, messageIds: readonly string[]): Promise<void> {
    return this.transport.request(
      `/v1/agents/${encodeURIComponent(agentId)}/messages/read`,
      {
        method: "POST",
        body: JSON.stringify({ messageIds }),
      },
    );
  }

  /** Use opaque message IDs to retrieve older history without offsets. */
  history(
    agentId: string,
    before?: string,
    signal?: AbortSignal,
  ): Promise<MessagePage> {
    const query = before ? `?${new URLSearchParams({ before })}` : "";
    return this.transport.request(
      `/v1/agents/${encodeURIComponent(agentId)}/messages${query}`,
      signal ? { signal } : {},
    );
  }

  /** Read progress without creating or switching model sessions. */
  status(agentId: string, signal?: AbortSignal): Promise<RuntimeStatus> {
    return this.transport.request(
      `/v1/agents/${encodeURIComponent(agentId)}/runtime`,
      signal ? { signal } : {},
    );
  }

  /** Submit one confirmation, distinguishing work in progress from a change in history. */
  async reset(agentId: string, lastMessageId: string | null): Promise<void> {
    try {
      await this.transport.request<void>(
        `/v1/agents/${encodeURIComponent(agentId)}/messages/reset`,
        { method: "POST", body: JSON.stringify({ lastMessageId }) },
      );
    } catch (error) {
      if (error instanceof HttpRequestError) {
        if (error.code === "CONVERSATION_BUSY")
          throw new HttpRequestError(
            error.status,
            "This teammate still has work in progress. Wait for it to finish, then try again.",
            error.code,
          );
        if (error.code === "CONVERSATION_CHANGED")
          throw new HttpRequestError(
            error.status,
            "The main thread changed. Review the latest messages before resetting it.",
            error.code,
          );
        throw error;
      }
      throw new Error(
        "We couldn’t confirm the reset. Check the chat before trying again.",
      );
    }
  }

  /**
   * Accept one deliberate submission; never automatically retry a POST. Blank text is left out, so a
   * message of only files is sent as attachments alone.
   */
  async send(agentId: string, input: MessageInput): Promise<MessageReceipt> {
    const text = input.text?.trim() ? input.text : undefined;
    const attachmentIds = input.attachmentIds?.length
      ? input.attachmentIds
      : undefined;
    try {
      return await this.transport.request(
        `/v1/agents/${encodeURIComponent(agentId)}/messages`,
        { method: "POST", body: JSON.stringify({ text, attachmentIds }) },
      );
    } catch (error) {
      if (
        error instanceof HttpRequestError &&
        error.code === "ATTACHMENT_UNAVAILABLE"
      )
        throw new HttpRequestError(
          error.status,
          "One of the files isn’t ready to send or is no longer available. Remove it or attach it again.",
          error.code,
        );
      throw error;
    }
  }
}
