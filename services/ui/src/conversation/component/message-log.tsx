import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { Button } from "@everything/ui/button";

/** Share scrolling, pagination and live announcements without sharing any conversation state or receipts. */
export function MessageLog({
  viewport,
  messages,
  label,
  hasOlder,
  loadingOlder,
  sentMessageId,
  onOlder,
  targetMessageId,
  typing,
  posts,
  children,
}: {
  viewport: RefObject<HTMLDivElement | null>;
  messages: readonly { readonly id: string }[];
  label: string;
  hasOlder: boolean;
  loadingOlder: boolean;
  sentMessageId: string | undefined;
  onOlder: () => Promise<unknown>;
  targetMessageId?: string | undefined;
  typing?: boolean;
  posts: ReactNode;
  children: ReactNode;
}) {
  const viewportSize = useRef({ width: 0, height: 0 });
  const follow = useRef(true);
  const previousHeight = useRef<number | null>(null);
  const newestId = messages.at(-1)?.id;
  const positionedTarget = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    follow.current = !targetMessageId;
    positionedTarget.current = undefined;
  }, [targetMessageId]);

  useLayoutEffect(() => {
    if (!targetMessageId) {
      if (positionedTarget.current) follow.current = true;
      positionedTarget.current = undefined;
      return;
    }
    const target = [
      ...(viewport.current?.querySelectorAll<HTMLElement>(
        "[data-message-id]",
      ) ?? []),
    ].find((element) => element.dataset.messageId === targetMessageId);
    if (!target) {
      positionedTarget.current = undefined;
      follow.current = false;
      return;
    }
    if (positionedTarget.current !== targetMessageId) {
      follow.current = false;
      previousHeight.current = null;
      const viewportHeight =
        viewport.current?.clientHeight ?? window.innerHeight;
      // Start long replies at their beginning instead of dropping the reader into the middle.
      target.scrollIntoView({
        block:
          target.getBoundingClientRect().height > viewportHeight
            ? "start"
            : "center",
      });
      positionedTarget.current = targetMessageId;
    }
  }, [messages, targetMessageId]);

  useLayoutEffect(() => {
    if (sentMessageId) follow.current = true;
  }, [sentMessageId]);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      if (follow.current) element.scrollTop = element.scrollHeight;
      viewportSize.current = {
        width: element.clientWidth,
        height: element.clientHeight,
      };
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    if (previousHeight.current !== null && !loadingOlder) {
      element.scrollTop = element.scrollHeight - previousHeight.current;
      previousHeight.current = null;
    } else if (follow.current) element.scrollTop = element.scrollHeight;
  }, [
    messages,
    loadingOlder,
    newestId,
    sentMessageId,
    typing,
    targetMessageId,
  ]);

  /** Anchor the reader's current position while fetching earlier messages. */
  async function loadOlder(): Promise<void> {
    const element = viewport.current;
    if (element)
      previousHeight.current = element.scrollHeight - element.scrollTop;
    follow.current = false;
    try {
      await onOlder();
    } catch {
      previousHeight.current = null;
    }
  }

  return (
    <div
      className="chat-history"
      ref={viewport}
      onScroll={(event) => {
        const element = event.currentTarget;
        // Resizing can emit scroll events before the observer restores the latest message.
        if (
          element.clientWidth !== viewportSize.current.width ||
          element.clientHeight !== viewportSize.current.height
        )
          return;
        follow.current =
          element.scrollHeight - element.scrollTop - element.clientHeight < 80;
      }}
    >
      {hasOlder && (
        <div className="chat-history-more">
          <Button
            variant="light"
            disabled={loadingOlder}
            onClick={() => void loadOlder()}
          >
            {loadingOlder
              ? "Loading earlier messages…"
              : "Load earlier messages"}
          </Button>
        </div>
      )}
      <div
        className="chat-messages"
        role="log"
        aria-label={label}
        aria-live="polite"
        aria-relevant="additions"
        onLoadCapture={() => {
          const element = viewport.current;
          if (element && follow.current)
            element.scrollTop = element.scrollHeight;
        }}
      >
        {posts}
      </div>
      {children}
    </div>
  );
}
