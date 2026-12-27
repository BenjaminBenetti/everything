import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation } from "react-router-dom";
import { useSession } from "../../session/component/session-provider.js";
import type { ReadbackClient } from "../interface/readback-client.js";
import { browserPlayback } from "../adapter/browser-playback.js";
import { ReadbackPlayer } from "../service/readback-player.js";

const ReadbackContext = createContext<{
  client: ReadbackClient;
  player: ReadbackPlayer;
} | null>(null);

/** A signed-in owner has one local audio output for previews, replay and listening. */
export function ReadbackProvider({
  client,
  children,
}: {
  client: ReadbackClient;
  children: ReactNode;
}) {
  const value = useMemo(
    () => ({ client, player: new ReadbackPlayer(client, browserPlayback) }),
    [client],
  );
  const { key } = useLocation();
  useLayoutEffect(() => {
    const stop = () => value.player.stop();
    const visibility = () => {
      if (document.hidden) stop();
    };
    /** Some dialogs, such as workspace image previews, are owned by the message itself. */
    const modal = (event: FocusEvent) => {
      const mode = value.player.snapshot().mode;
      if (
        mode &&
        mode !== "preview" &&
        event.target instanceof Element &&
        event.target.closest('[role="dialog"], [role="alertdialog"]')
      )
        stop();
    };
    document.addEventListener("visibilitychange", visibility);
    document.addEventListener("focusin", modal);
    window.addEventListener("pagehide", stop);
    window.addEventListener("offline", stop);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      document.removeEventListener("focusin", modal);
      window.removeEventListener("pagehide", stop);
      window.removeEventListener("offline", stop);
      stop();
    };
  }, [key, value]);
  return (
    <ReadbackContext.Provider value={value}>
      {children}
    </ReadbackContext.Provider>
  );
}

/** Controls and the composer share the same cancellation boundary. */
export function useReadback() {
  const value = useContext(ReadbackContext);
  if (!value) throw new Error("ReadbackProvider is required");
  return value;
}

/** Subscribe only in components that present playback state. */
export function usePlayback() {
  const { player } = useReadback();
  return useSyncExternalStore(
    player.subscribe,
    player.snapshot,
    player.snapshot,
  );
}

/** Read only persisted, non-secret preferences. No catalog or speech request runs in the background. */
export function useReadbackSettings() {
  const { profile } = useSession();
  const { client } = useReadback();
  return useQuery({
    queryKey: ["readback", profile?.subject, "settings"],
    queryFn: ({ signal }) => client.settings(signal),
    enabled: !!profile,
    retry: false,
    gcTime: 0,
  });
}
