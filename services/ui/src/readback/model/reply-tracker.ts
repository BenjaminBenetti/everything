import type { ChatMessage } from "@everything/conversation-contracts";
import type { ChannelMessage } from "@everything/conversation-contracts/channel";

/** The queue needs only publication and sender IDs. No message text leaves the history query. */
export interface Reply {
  readonly messageId: string;
  readonly agentId: string;
}

type Publication = ChatMessage | ChannelMessage;

/**
 * Track the tail of successful latest-page reads only. Never infer order from clocks, the loaded
 * history, or a user send receipt. A reset or a gap invalidates the entire listening session.
 */
export class ReplyTracker {
  private last: string | undefined;
  private readonly seen = new Set<string>();

  /** Seed a fresh baseline after the owner opts in. */
  constructor(
    initial: readonly Publication[],
    private readonly directId?: string,
  ) {
    for (const item of initial) this.seen.add(item.id);
    this.last = initial.at(-1)?.id;
  }

  /** Return null when there is no evidence that the new history continues the previous one. */
  append(page: readonly Publication[]): Reply[] | null {
    const index =
      this.last === undefined
        ? -1
        : page.findIndex((item) => item.id === this.last);
    if (this.last !== undefined && index < 0) return null;
    const result: Reply[] = [];
    for (const item of page.slice(index + 1)) {
      if (this.seen.has(item.id)) continue;
      this.seen.add(item.id);
      if (this.seen.size > 300)
        this.seen.delete(this.seen.values().next().value!);
      const agentId =
        "sender" in item
          ? item.sender?.id
          : item.role === "assistant"
            ? this.directId
            : undefined;
      if (agentId) result.push({ agentId, messageId: item.id });
    }
    this.last = page.at(-1)?.id;
    return result;
  }
}
