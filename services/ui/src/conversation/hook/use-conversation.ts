import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../../session/component/session-provider.js";
import { useReadback } from "../../readback/component/readback-provider.js";
import { useConversationClient } from "../component/conversation-provider.js";
import type { MessageInput } from "../interface/conversation-client.js";
import { useMessagePages } from "./use-message-pages.js";
import { useRecordAgentInteraction } from "../../agent/hook/use-recent-agents.js";

/** Coordinate history and progress, keeping the background indicator current through its idle grace period. */
export function useConversation(agentId: string, targetMessageId?: string) {
  const client = useConversationClient();
  const { player } = useReadback();
  const { profile } = useSession();
  const queries = useQueryClient();
  useRecordAgentInteraction(agentId);
  const searchedCursor = useRef<string | undefined>(undefined);
  const snapshot = useQuery({
    queryKey: ["conversation", profile?.subject, agentId],
    /** Read progress first so an idle result is followed by all committed replies. */
    queryFn: async ({ signal }) => {
      const runtime = await client.status(agentId, signal);
      const page = await client.history(agentId, undefined, signal);
      return { runtime, page };
    },
    enabled: !!profile,
    // Returning to a closed chat must not briefly render messages reset on another device.
    gcTime: 0,
    retry: false,
    // An open conversation receives replies even when another tab or window has focus.
    refetchIntervalInBackground: true,
    // Keep polling every second while a displayed background count is waiting to expire.
    refetchInterval: (query) => {
      const runtime = query.state.data?.runtime;
      return runtime?.status === "running" ||
        (runtime?.backgroundCount ?? 0) > 0
        ? 1000
        : 5000;
    },
  });
  const { history, older } = useMessagePages(snapshot.data?.page, (cursor) =>
    client.history(agentId, cursor),
  );
  const send = useMutation({
    mutationFn: async (input: MessageInput) => {
      await player.beforeSend();
      return client.send(agentId, input);
    },
    retry: false,
    /** Refresh saved input, progress, and recency after the message has been persisted. */
    onSuccess: () => {
      void snapshot.refetch();
      void queries.invalidateQueries({
        queryKey: ["agents", profile?.subject, "recent"],
      });
    },
  });
  const targetFound = !!history?.messages.some(
    (message) => message.id === targetMessageId,
  );
  useEffect(() => {
    searchedCursor.current = undefined;
  }, [targetMessageId]);
  useEffect(() => {
    const cursor = history?.nextCursor;
    if (
      !targetMessageId ||
      targetFound ||
      !cursor ||
      older.isPending ||
      older.isError ||
      searchedCursor.current === cursor
    )
      return;
    searchedCursor.current = cursor;
    older.mutate(cursor);
  }, [
    history,
    targetMessageId,
    targetFound,
    older.isPending,
    older.isError,
    older.mutate,
  ]);
  return {
    history,
    snapshot,
    send,
    older,
    targetFound,
    /** Allow an interrupted deep-link lookup to resume at the last durable history cursor. */
    retryTarget: () => {
      searchedCursor.current = undefined;
      older.reset();
    },
  };
}
