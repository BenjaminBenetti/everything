import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  Channel,
  ChannelSettings,
} from "@everything/conversation-contracts/channel";
import { useMessagePages } from "../../conversation/hook/use-message-pages.js";
import { HttpRequestError } from "../../http/model/http-request-error.js";
import { useSession } from "../../session/component/session-provider.js";
import { useReadback } from "../../readback/component/readback-provider.js";
import type { ChannelClient } from "../interface/channel-client.js";

/** An expired or refused browser session must hide previously cached channel content. */
export function accessDenied(error: Error | null): boolean {
  return (
    error instanceof HttpRequestError &&
    (error.status === 401 || error.status === 403)
  );
}

/** Refresh only while a channels page is open, including changes made in another tab. */
export function useChannels(client: ChannelClient) {
  const { profile } = useSession();
  return useQuery({
    queryKey: ["channels", profile?.subject, "directory"],
    queryFn: ({ signal }) => client.list(signal),
    enabled: !!profile,
    gcTime: 0,
    retry: false,
    refetchInterval: 5000,
    refetchIntervalInBackground: true,
  });
}

type Change =
  | { kind: "save"; channel: Channel | null; settings: ChannelSettings }
  | { kind: "delete"; channel: Channel };

/** Invalidate the visible channel and directory together, including after a conflicting edit. */
export function useChannelChanges(client: ChannelClient) {
  const { profile } = useSession();
  const queries = useQueryClient();
  return useMutation({
    retry: false,
    mutationFn: async (change: Change) => {
      const { channel } = change;
      if (change.kind === "delete") {
        await client.delete(change.channel);
        return null;
      }
      return channel
        ? client.update(channel, change.settings)
        : client.create(change.settings);
    },
    onSettled: () => {
      void queries.invalidateQueries({
        queryKey: ["channels", profile?.subject],
      });
    },
  });
}

/** Discard cached transcripts on exit. A new route always starts from its own public history. */
export function useChannel(client: ChannelClient, id: string) {
  const { player } = useReadback();
  const { profile } = useSession();
  const snapshot = useQuery({
    queryKey: ["channels", profile?.subject, "messages", id],
    queryFn: ({ signal }) => client.read(id, undefined, signal),
    enabled: !!profile,
    gcTime: 0,
    retry: false,
    refetchIntervalInBackground: true,
    refetchInterval: (query) => {
      if (
        query.state.error instanceof HttpRequestError &&
        query.state.error.status === 404
      )
        return false;
      return query.state.data?.activity.status === "running" ? 1000 : 5000;
    },
  });
  const { history, older } = useMessagePages(snapshot.data, (cursor) =>
    client.read(id, cursor),
  );
  /** Refresh even after a network interruption. Never automatically resubmit a post. */
  function refresh(): void {
    void snapshot.refetch();
  }
  const send = useMutation({
    mutationFn: async ({
      channel,
      text,
    }: {
      channel: Channel;
      text: string;
    }) => {
      await player.beforeSend();
      return client.send(channel, text);
    },
    retry: false,
    onSettled: refresh,
  });
  const stop = useMutation({
    mutationFn: () => client.stop(id),
    retry: false,
    onSettled: refresh,
  });
  return { snapshot, history, older, send, stop };
}
