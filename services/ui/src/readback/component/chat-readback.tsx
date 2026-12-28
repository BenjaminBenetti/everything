import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Pause, Play } from "lucide-react";
import { IconButton } from "@everything/ui/button";
import type { ChatMessage } from "@everything/conversation-contracts";
import type { ChannelMessage } from "@everything/conversation-contracts/channel";
import type { ReadbackSetting } from "@everything/conversation-contracts/readback";
import { isActiveProvider } from "@everything/provider-contracts/inference";
import { useAgents } from "../../agent/component/agent-directory-provider.js";
import { useProviders } from "../../provider/component/provider-connections-context.js";
import { useSession } from "../../session/component/session-provider.js";
import {
  listeningFingerprint,
  listeningKey,
  listeningPreferences,
} from "../adapter/listening-preferences.js";
import {
  listeningConfiguration,
  type ReadbackScope,
} from "../model/listening-configuration.js";
import { readbackConnections } from "../model/readback-notice.js";
import { ReplyTracker, type Reply } from "../model/reply-tracker.js";
import { ReadbackToggle } from "./readback-toggle.js";
import {
  usePlayback,
  useReadback,
  useReadbackSettings,
} from "./readback-provider.js";

type Page = readonly (ChatMessage | ChannelMessage)[];

/** A hidden or interrupted visit needs a new gesture or a return to the chat. */
function canRestore(): boolean {
  return (
    !document.hidden &&
    navigator.onLine &&
    !document.querySelector('[role="dialog"], [role="alertdialog"]')
  );
}

/** Only the latest page and a fresh read can establish a listening baseline. */
export interface ChatReadbackProps {
  scope: ReadbackScope;
  page: Page | undefined;
  refresh: () => Promise<Page | undefined>;
}

/** Keep the settings and baseline captured at opt-in independent of the paginated chat log. */
export function ChatReadback({ scope, page, refresh }: ChatReadbackProps) {
  const { player } = useReadback();
  const { profile } = useSession();
  const key = profile?.subject && listeningKey(profile.subject, scope);
  const playback = usePlayback();
  const settings = useReadbackSettings();
  const providers = useProviders();
  const active = new Map(
    providers.data
      ?.filter(isActiveProvider)
      .map((item) => [item.provider, item]),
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
  const configuration = listeningConfiguration(scope, voices, active, team);
  const [notice, setNotice] = useState("");
  const [starting, setStarting] = useState(false);
  const speaker = useRef<HTMLButtonElement>(null);
  const { mode, phase, current, queued } = playback;
  const listening = mode === "automatic";
  const tracker = useRef<ReplyTracker | null>(null);
  const pinned = useRef<string | null>(null);
  const unavailable = Array.from(voices.values()).some(
    (voice) =>
      (voice.provider !== "grok" && voice.provider !== "xai") ||
      !active.has(voice.provider),
  );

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

  // Leaving discards the listener, cursor and queue. Only the speaker changes the preference.
  useLayoutEffect(
    () => () => {
      pinned.current = null;
      tracker.current = null;
      player.stop();
    },
    [player, key],
  );
  useLayoutEffect(() => {
    if (!listening) {
      pinned.current = null;
      tracker.current = null;
      setStarting(false);
    }
  }, [listening]);

  // A refresh can revoke the displayed connection, never replace it for an existing listener.
  useLayoutEffect(() => {
    if (player.snapshot().mode === "preview") return;
    if (
      pinned.current &&
      (pinned.current !== configuration ||
        unavailable ||
        providers.isError ||
        settings.isError)
    ) {
      player.stop(
        "A voice or connection changed. Check Edit teammate → Model settings → Voice.",
      );
    }
  }, [player, configuration, unavailable, settings.isError, providers.isError]);

  // Only latest-page publications can advance the cursor.
  useLayoutEffect(() => {
    if (!page) {
      tracker.current = null;
      if (player.snapshot().mode !== "preview") player.stop();
      return;
    }
    if (!tracker.current || player.snapshot().mode !== "automatic") return;
    const replies = tracker.current.append(page);
    if (replies === null) {
      player.stop(
        page.length
          ? "Chat history changed. Check the latest replies before listening again."
          : "",
      );
      return;
    }
    player.enqueue(
      replies.flatMap((reply) => {
        const setting = voices.get(reply.agentId);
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
    if (unavailable)
      return "A saved Grok connection is unavailable. Reconnect it in Model providers.";
    return "";
  }
  const hint = guidance();

  /** Both entry paths need a new baseline. Only a successful manual start can create an opt-in. */
  function listen(remember: boolean): void {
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
    pinned.current = configuration;
    tracker.current = null;
    setStarting(true);
    let fingerprint: string | null = null;
    player.listen(
      target,
      async (signal) => {
        const [latest, token] = await Promise.all([
          refresh().catch(() => undefined),
          remember && key ? listeningFingerprint(key, configuration) : null,
        ]);
        if (signal.aborted || pinned.current !== configuration) return;
        if (!latest) {
          player.stop("Couldn’t refresh the chat. Try again.");
          return;
        }
        fingerprint = token;
        tracker.current = new ReplyTracker(latest, direct);
        setStarting(false);
      },
      () => {
        if (key && fingerprint) listeningPreferences.write(key, fingerprint);
      },
    );
    if (player.snapshot().mode !== "automatic") {
      pinned.current = null;
      setStarting(false);
    }
  }

  // A stop or another gesture changes the snapshot, even if the player is already idle again.
  const restore = useRef<{ idle: typeof playback; saved: string } | null>(null);
  useLayoutEffect(() => {
    if (!key || !canRestore()) return;
    const saved = listeningPreferences.read(key);
    const idle = player.snapshot();
    if (!saved || idle.mode) return;
    restore.current = { idle, saved };
    // A quick return may reuse the directory's cached provider list.
    if (providers.data && !providers.isFetchedAfterMount)
      void providers.refetch({ cancelRefetch: false });
    return () => {
      restore.current = null;
    };
  }, [player, key]);

  // Consume the one opportunity for this visit. Polls and failed starts cannot re-arm it.
  const ready =
    !loading &&
    settings.isFetchedAfterMount &&
    providers.isFetchedAfterMount &&
    !settings.isFetching &&
    !providers.isFetching &&
    !agents.isPending;
  const checkModel = Array.from(voices.values()).some(
    (voice) => voice.rewriteActions,
  );
  const modelChecked = !checkModel || agents.isFetchedAfterMount;
  const modelError = checkModel && agents.isError;
  useLayoutEffect(() => {
    if (!restore.current || !ready) return;
    const { idle, saved } = restore.current;
    if (!key || hint || player.snapshot() !== idle || !canRestore()) {
      restore.current = null;
      return;
    }
    // A rewrite could use a newly selected model even when the voice revision is unchanged.
    if (!modelChecked) {
      void agents.refetch({ cancelRefetch: false });
      return;
    }
    restore.current = null;
    if (modelError) return;
    let cancelled = false;
    void listeningFingerprint(key, configuration).then((fingerprint) => {
      if (
        !cancelled &&
        fingerprint === saved &&
        player.snapshot() === idle &&
        canRestore() &&
        listeningPreferences.read(key) === saved
      )
        listen(false);
    });
    return () => {
      cancelled = true;
    };
  }, [ready, key, hint, configuration, modelChecked, modelError]);

  function toggle(): void {
    if (listening) {
      if (key) listeningPreferences.write(key, null);
      return player.stop();
    }
    if (hint) return player.stop(hint);
    listen(true);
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

  return (
    <>
      <ReadbackToggle
        speaker={speaker}
        hint={hint}
        description={
          hint ||
          (direct
            ? "Uses " + connection + "."
            : "Only teammates with a voice are read aloud.")
        }
        disabled={loading && !listening}
        listening={listening}
        onToggle={toggle}
      />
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
