import { useCallback, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useDesktopNotificationServices } from "../../notification/component/desktop-notification-provider.js";
import { useSession } from "../../session/component/session-provider.js";
import { updateQueryRoot } from "../../update/hook/use-updates.js";
import { useReadback } from "../../readback/component/readback-provider.js";

/** Clear cached pages and cancel in-flight reads in every open tab of this signed-in workspace. */
export function useConversationResets() {
  const cache = useQueryClient();
  const { profile } = useSession();
  const { notifier } = useDesktopNotificationServices();
  const { player } = useReadback();
  const channel = useRef<BroadcastChannel | null>(null);
  const owner = profile?.subject;
  const refresh = useCallback(
    (agentId: string) => {
      player.resetConversation(agentId);
      notifier.resetConversation(agentId);
      void cache.resetQueries({ queryKey: ["conversation", owner, agentId] });
      void cache.resetQueries({ queryKey: [...updateQueryRoot, owner] });
    },
    [cache, notifier, owner, player],
  );

  useEffect(() => {
    if (!owner || typeof BroadcastChannel === "undefined") return;
    let updates: BroadcastChannel;
    try {
      updates = new BroadcastChannel(`everything-main-reset:${owner}`);
    } catch {
      // Browsers with restricted storage still receive the next server snapshot.
      return;
    }
    channel.current = updates;
    updates.onmessage = ({ data }) => {
      if (typeof data === "string") refresh(data);
    };
    return () => {
      channel.current = null;
      updates.close();
    };
  }, [owner, refresh]);

  return (agentId: string) => {
    refresh(agentId);
    channel.current?.postMessage(agentId);
  };
}
