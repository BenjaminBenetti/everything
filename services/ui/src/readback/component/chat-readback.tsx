import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Pause, Play, Volume2, VolumeX } from "lucide-react";
import { IconButton } from "@everything/ui/button";
import type { ChatMessage } from "@everything/conversation-contracts";
import type { ChannelMessage } from "@everything/conversation-contracts/channel";
import type { ReadbackSetting } from "@everything/conversation-contracts/readback";
import { isActiveProvider } from "@everything/provider-contracts/inference";
import { useAgents } from "../../agent/component/agent-directory-provider.js";
import { useProviders } from "../../provider/component/provider-connections-context.js";
import { readbackConnections } from "../model/readback-notice.js";
import { ReplyTracker, type Reply } from "../model/reply-tracker.js";
import {
  usePlayback,
  useReadback,
  useReadbackSettings,
} from "./readback-provider.js";

type Page = readonly (ChatMessage | ChannelMessage)[];
type Scope =
  | { agentId: string }
  | { channelId: string; revision: string; memberIds: readonly string[] };

/** Only the latest page and a fresh read can establish a listening baseline. */
export interface ChatReadbackProps {
  scope: Scope;
  page: Page | undefined;
  refresh: () => Promise<Page | undefined>;
}

/** Keep the settings and baseline captured at opt-in independent of the paginated chat log. */
export function ChatReadback({ scope, page, refresh }: ChatReadbackProps) {
  const { player } = useReadback();
  const playback = usePlayback();
  const settings = useReadbackSettings();
  const providers = useProviders();
  const active = new Set(
    providers.data?.filter(isActiveProvider).map((item) => item.provider),
  );
  const agents = useAgents();
  const direct = "agentId" in scope ? scope.agentId : undefined;
  const members = "memberIds" in scope ? scope.memberIds : [scope.agentId];
  const voices = new Map(
    settings.data
      ?.filter((setting) => members.includes(setting.agentId))
      .map((setting) => [setting.agentId, setting]),
  );
  const team = new Map(agents.data?.map((agent) => [agent.id, agent]));
  const [notice, setNotice] = useState("");
  const [starting, setStarting] = useState(false);
  const speaker = useRef<HTMLButtonElement>(null);
  const { mode, phase, current, queued } = playback;
  const listening = mode === "automatic";
  const tracker = useRef<ReplyTracker | null>(null);
  const pinned = useRef<Map<string, ReadbackSetting> | null>(null);
  const roster = members.join(",");
  const channelRevision = "channelId" in scope ? scope.revision : undefined;
  const usable = (voice: ReadbackSetting) =>
    active.has(voice.provider) && !providers.isError && !settings.isError;

  /** Requests contain no text and a channel request has no caller-selected sender. */
  function item({ agentId, messageId }: Reply, setting: ReadbackSetting) {
    const target =
      "channelId" in scope
        ? { channelId: scope.channelId }
        : { agentId: scope.agentId };
    return {
      name: team.get(agentId)?.name ?? "Teammate",
      request: { ...target, messageId, revision: setting.revision, part: 0 },
    };
  }

  // Only restore focus if the disappearing playback control still owns it.
  const playbackButton = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => {
      if (document.activeElement === button)
        speaker.current?.focus({ preventScroll: true });
    };
  }, []);

  // Keep guidance out of the layout and leave the player's error available to the voice editor.
  useEffect(() => {
    setNotice(playback.notice);
    if (!playback.notice) return;
    const timeout = window.setTimeout(() => setNotice(""), 7000);
    return () => window.clearTimeout(timeout);
  }, [playback]);

  // A route or roster change always requires another opt-in.
  useLayoutEffect(
    () => () => {
      pinned.current = null;
      tracker.current = null;
      player.stop();
    },
    [player, roster, channelRevision],
  );
  useLayoutEffect(() => {
    if (!listening) {
      pinned.current = null;
      setStarting(false);
    }
  }, [listening]);

  // A refresh can revoke the displayed connection, never replace it for an existing listener.
  useLayoutEffect(() => {
    if (player.snapshot().mode === "preview") return;
    const selected = pinned.current;
    if (
      selected &&
      (members.some((id) => voices.has(id) !== selected.has(id)) ||
        Array.from(selected).some(
          ([key, setting]) =>
            voices.get(key)?.revision !== setting.revision || !usable(setting),
        ))
    ) {
      player.stop(
        "A voice or connection changed. Check Edit teammate → Model settings → Voice.",
      );
    }
  }, [
    player,
    settings.data,
    settings.isError,
    providers.data,
    providers.isError,
  ]);

  // Only latest-page publications can advance the cursor.
  useLayoutEffect(() => {
    if (!page) {
      tracker.current = null;
      if (player.snapshot().mode !== "preview") player.stop();
      return;
    }
    const replies = tracker.current?.append(page);
    if (!replies) {
      tracker.current = new ReplyTracker(page, direct);
      if (replies === null && player.snapshot().mode !== "preview")
        player.stop(
          page.length && player.snapshot().mode === "automatic"
            ? "Chat history changed. Check the latest replies before listening again."
            : "",
        );
      return;
    }
    const enabled = pinned.current;
    if (!enabled || starting || player.snapshot().mode !== "automatic") return;
    player.enqueue(
      replies.flatMap((reply) => {
        const setting = enabled.get(reply.agentId);
        return setting ? [item(reply, setting)] : [];
      }),
    );
  }, [page, player, direct]);

  const loading = !page || settings.isPending || providers.isPending;
  const voice = direct ? voices.get(direct) : undefined;
  const connection = voice ? readbackConnections[voice.provider] : "Grok";

  /** A missing channel voice is silent. A disconnected saved voice must never switch providers. */
  function guidance(): string {
    if (!page) return "Waiting for the chat to load…";
    if (settings.isPending || providers.isPending)
      return "Loading voice settings…";
    if (settings.isError || providers.isError)
      return "Couldn’t load voice settings. Try again in Edit teammate → Model settings → Voice.";
    if (!members.length) return "Add a teammate in Channel settings first.";
    if (!voices.size)
      return "Choose a voice in Edit teammate → Model settings → Voice.";
    if (Array.from(voices.values()).some((setting) => !usable(setting)))
      return "A saved Grok connection is unavailable. Reconnect it in Model providers.";
    return "";
  }
  const hint = guidance();

  /** A fresh read after the gesture excludes already-saved replies missing from a stale poll. */
  function toggle(): void {
    if (listening) return player.stop();
    if (hint) return player.stop(hint);
    const target =
      "channelId" in scope
        ? {
            channelId: scope.channelId,
            revision: scope.revision,
            voices: Array.from(voices, ([agentId, { revision }]) => ({
              agentId,
              revision,
            })),
          }
        : {
            agentId: scope.agentId,
            revision: voices.get(scope.agentId)!.revision,
          };
    pinned.current = voices;
    setStarting(true);
    player.listen(target, async (signal) => {
      const latest = await refresh().catch(() => undefined);
      if (signal.aborted || pinned.current !== voices) return;
      if (!latest) {
        player.stop("Couldn’t refresh the chat. Try again.");
        return;
      }
      tracker.current = new ReplyTracker(latest, direct);
      setStarting(false);
    });
    if (player.snapshot().mode !== "automatic") {
      pinned.current = null;
      setStarting(false);
    }
  }

  // Announce progress without moving the draft or adding a visible player.
  const name = current && "name" in current ? current.name : undefined;
  const blocked = phase === "blocked";
  const paused = phase === "paused";
  let status = "";
  if (listening) {
    if (blocked) status = "Playback paused. Tap to resume.";
    else if (name) {
      const action =
        phase === "loading"
          ? "Preparing "
          : paused
            ? "Paused · "
            : "Reading · ";
      status = action + name + (queued ? " · " + queued + " queued" : "");
    } else if (starting) status = "Checking for the latest replies…";
    else if (phase === "loading") status = "Starting audio…";
    else status = "Reading new replies with " + connection;
  }

  const label = listening
    ? "Stop reading new replies"
    : "Read new replies aloud with Grok";
  return (
    <>
      <IconButton
        ref={speaker}
        className="readback-toggle"
        label={label}
        title={hint || label}
        aria-description={
          hint ||
          (direct
            ? "Uses " +
              connection +
              ". Playback may use your plan or incur API charges."
            : "Only teammates with a voice are read aloud. Playback may use your plan or incur API charges.")
        }
        disabled={loading && !listening}
        aria-pressed={listening}
        onClick={toggle}
      >
        {listening ? (
          <Volume2 aria-hidden="true" />
        ) : (
          <VolumeX aria-hidden="true" />
        )}
      </IconButton>
      {listening && (phase === "playing" || paused || blocked) && (
        <IconButton
          ref={playbackButton}
          label={
            blocked
              ? "Tap to resume"
              : paused
                ? "Resume playback"
                : "Pause playback"
          }
          onClick={() => (paused || blocked ? player.resume() : player.pause())}
        >
          {paused || blocked ? (
            <Play aria-hidden="true" />
          ) : (
            <Pause aria-hidden="true" />
          )}
        </IconButton>
      )}
      <span className="sr-only readback-status" role="status">
        {status}
      </span>
      {notice && (
        <span className="readback-notice" role="alert">
          {notice}
        </span>
      )}
    </>
  );
}
