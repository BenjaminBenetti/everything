import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ChevronRight,
  Pause,
  Play,
  Settings2,
  SkipForward,
  Square,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { Button, IconButton } from "@everything/ui/button";
import { Dialog } from "@everything/ui/dialog";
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
import { VoiceDialog } from "./voice-dialog.js";

type Page = readonly (ChatMessage | ChannelMessage)[];
type Scope =
  | { agentId: string }
  | { channelId: string; revision: string; memberIds: readonly string[] };
interface Controls {
  ready: boolean;
  connection: string;
  starting: boolean;
  listening: boolean;
  currentId: string | undefined;
  toggle(): void;
  replay(reply: Reply): void;
  setup(): void;
}
const ChatContext = createContext<Controls | null>(null);

/** Keep the settings and baseline captured at opt-in independent of the paginated chat log. */
export function ChatReadback({
  scope,
  page,
  refresh,
  children,
}: {
  scope: Scope;
  page: Page | undefined;
  refresh: () => Promise<Page | undefined>;
  children: ReactNode;
}) {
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
    settings.data?.map((setting) => [setting.agentId, setting]),
  );
  const team = new Map(agents.data?.map((agent) => [agent.id, agent]));
  const [dialog, setDialog] = useState<string | null>(null);
  const [rosterChoice, setRosterChoice] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const listening = playback.mode === "automatic";
  const current = playback.current?.request;
  const currentId =
    current && "messageId" in current ? current.messageId : undefined;
  const tracker = useRef<ReplyTracker | null>(null);
  const pinned = useRef<Map<string, ReadbackSetting> | null>(null);
  const roster = members.join(",");
  const channelRevision = "channelId" in scope ? scope.revision : undefined;
  const usable = (voice: ReadbackSetting | undefined) =>
    !!voice &&
    active.has(voice.provider) &&
    !providers.isError &&
    !settings.isError;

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
        "A voice or connection changed. Check Voice settings before listening again.",
      );
    } else if (
      current &&
      "messageId" in current &&
      !settings.data?.some(
        (voice) => voice.revision === current.revision && usable(voice),
      )
    ) {
      player.stop(
        "This voice changed. Check Voice settings before playing this reply again.",
      );
    }
  }, [
    player,
    settings.data,
    settings.isError,
    providers.data,
    providers.isError,
    current,
  ]);

  // Only latest-page publications can advance the cursor. Empty/disjoint replacement stops replay too.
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

  /** A fresh read after the gesture excludes already-saved replies missing from a stale poll. */
  function listen(): void {
    setDialog(null);
    const enabled = new Map(voices);
    for (const id of enabled.keys())
      if (!members.includes(id)) enabled.delete(id);
    if (
      !page ||
      !enabled.size ||
      Array.from(enabled.values()).some((voice) => !usable(voice))
    )
      return;
    const target =
      "channelId" in scope
        ? {
            channelId: scope.channelId,
            revision: scope.revision,
            voices: Array.from(enabled, ([agentId, { revision }]) => ({
              agentId,
              revision,
            })),
          }
        : {
            agentId: scope.agentId,
            revision: enabled.get(scope.agentId)!.revision,
          };
    pinned.current = enabled;
    setStarting(true);
    player.listen(target, async (signal) => {
      const latest = await refresh().catch(() => undefined);
      if (signal.aborted || pinned.current !== enabled) return;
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

  /** Remember the actual opener across a roster and its nested choices. */
  function open(id = direct ?? "roster"): void {
    player.stop();
    setRosterChoice(null);
    document
      .querySelector("[data-dialog-return]")
      ?.removeAttribute("data-dialog-return");
    const opener = document.activeElement;
    // Opening settings closes the playback bar. Return to the visible speaker in that case.
    const target = opener?.closest(".readback-bar")
      ? Array.from(
          document.querySelectorAll<HTMLElement>(".readback-toggle"),
        ).find((el) => el.getClientRects().length)
      : opener;
    if (target instanceof HTMLElement)
      target.setAttribute("data-dialog-return", "");
    setDialog(id);
  }

  function toggle(): void {
    if (listening) player.stop();
    else if (!direct || !usable(voices.get(direct))) open();
    else listen();
  }

  function replay(reply: Reply): void {
    if (currentId === reply.messageId) {
      if (listening) player.skip();
      else player.stop();
      return;
    }
    const voice = voices.get(reply.agentId);
    if (!voice || !usable(voice)) {
      if (team.has(reply.agentId)) open(reply.agentId);
      else player.stop("This teammate no longer has a voice.");
      return;
    }
    player.play(item(reply, voice));
  }

  const editing = dialog ? team.get(dialog) : undefined;
  const voice = direct && voices.get(direct);
  const ready = !!page && !settings.isPending && !providers.isPending;
  const count = members.filter((id) => voices.has(id)).length;
  const unavailable = members.some(
    (id) => voices.has(id) && !usable(voices.get(id)),
  );
  return (
    <ChatContext.Provider
      value={{
        ready,
        connection: voice ? readbackConnections[voice.provider] : "Grok",
        starting,
        listening,
        currentId,
        toggle,
        replay,
        setup: () => open(),
      }}
    >
      {children}
      {dialog === "roster" && (
        <Dialog
          title="Channel voices"
          description="Grok reads new replies in order using each teammate’s AI voice. Teammates without a voice are skipped."
          className="readback-dialog"
          onClose={() => setDialog(null)}
          footer={
            <div className="dialog-actions">
              <Button variant="light" onClick={() => setDialog(null)}>
                Cancel
              </Button>
              <Button
                disabled={!ready || !count || unavailable}
                onClick={listen}
              >
                <Volume2 aria-hidden="true" />
                Read new replies
              </Button>
            </div>
          }
        >
          <div className="readback-setup">
            <p className="readback-usage">
              Reply text goes to Grok. Each voice uses the connection shown and
              may use your plan or incur API charges.
            </p>
            {settings.isError || providers.isError ? (
              <div role="alert">
                <p>Couldn’t load voice settings.</p>
                <Button
                  variant="light"
                  onClick={() => {
                    void settings.refetch();
                    void providers.refetch();
                  }}
                >
                  Try again
                </Button>
              </div>
            ) : (
              members.map((id) => {
                const agent = team.get(id);
                const voice = voices.get(id);
                return (
                  <button
                    className="readback-member"
                    type="button"
                    key={id}
                    disabled={!agent}
                    autoFocus={id === rosterChoice}
                    onClick={() => {
                      setRosterChoice(id);
                      setDialog(id);
                    }}
                  >
                    <strong>{agent?.name ?? "Teammate unavailable"}</strong>
                    <span>
                      {voice
                        ? voice.voiceName +
                          " · " +
                          readbackConnections[voice.provider] +
                          (usable(voice) ? "" : " · unavailable")
                        : "Set up voice"}
                    </span>
                    <ChevronRight aria-hidden="true" />
                  </button>
                );
              })
            )}
            {!members.length && (
              <p>Add teammates to the channel to set up voices.</p>
            )}
          </div>
        </Dialog>
      )}
      {editing && (
        <VoiceDialog
          key={editing.id}
          agent={editing}
          onClose={() => setDialog(rosterChoice ? "roster" : null)}
        />
      )}
    </ChatContext.Provider>
  );
}

/** The same control appears in the visible desktop or mobile header. */
export function ReadbackToggle() {
  const controls = useContext(ChatContext);
  if (!controls) return null;
  return (
    <IconButton
      label={
        controls.listening
          ? "Stop reading new replies"
          : "Read new replies aloud with Grok"
      }
      className="readback-toggle"
      aria-description={
        "Uses " +
        controls.connection +
        ". Playback may use your plan or incur API charges."
      }
      disabled={!controls.ready && !controls.listening}
      aria-pressed={controls.listening}
      onClick={controls.toggle}
    >
      {controls.listening ? (
        <Volume2 aria-hidden="true" />
      ) : (
        <VolumeX aria-hidden="true" />
      )}
      <span>
        {controls.listening ? "Reading new replies" : "Read new replies"}
      </span>
    </IconButton>
  );
}

/** Only saved teammate messages expose manual playback, including older pages. */
export function ReadReply({ agentId, messageId }: Reply) {
  const controls = useContext(ChatContext);
  if (!controls) return null;
  const active = controls.currentId === messageId;
  return (
    <IconButton
      className="readback-reply"
      label={
        active ? "Stop reading this reply" : "Read this reply aloud with Grok"
      }
      aria-pressed={active}
      disabled={!controls.ready && !active}
      onClick={() => controls.replay({ agentId, messageId })}
    >
      {active ? <Square aria-hidden="true" /> : <Volume2 aria-hidden="true" />}
    </IconButton>
  );
}

/** The composer and its keyboard handlers stay mounted while audio controls appear or disappear. */
export function ReadbackBar() {
  const controls = useContext(ChatContext);
  const { player } = useReadback();
  const { mode, phase, notice, current, queued } = usePlayback();
  if (!controls || mode === "preview" || (!mode && !notice)) return null;
  const name = current && "name" in current ? current.name : undefined;
  const paused = phase === "paused";
  let status = "Reading new replies with " + controls.connection;
  if (notice) status = notice;
  else if (phase === "blocked") status = "Playback paused";
  else if (name) {
    const action =
      phase === "loading" ? "Preparing " : paused ? "Paused · " : "Reading · ";
    status = action + name + (queued ? " · " + queued + " queued" : "");
  } else if (controls.starting) status = "Checking for the latest replies…";
  else if (phase === "loading") status = "Starting audio…";
  return (
    <div
      className="readback-bar"
      data-notice={!!notice}
      role="group"
      aria-label="Reply playback"
    >
      <p role="status" title={status}>
        {status}
      </p>
      {phase === "blocked" && (
        <button className="text-link" onClick={() => player.resume()}>
          Tap to resume
        </button>
      )}
      {(phase === "playing" || paused) && (
        <IconButton
          label={paused ? "Resume playback" : "Pause playback"}
          onClick={() => (paused ? player.resume() : player.pause())}
        >
          {paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}
        </IconButton>
      )}
      {name && mode === "automatic" && (
        <IconButton label="Skip reply" onClick={() => player.skip()}>
          <SkipForward aria-hidden="true" />
        </IconButton>
      )}
      <IconButton
        label="Voice settings"
        aria-haspopup="dialog"
        onClick={controls.setup}
      >
        <Settings2 aria-hidden="true" />
      </IconButton>
      <IconButton
        label={notice ? "Dismiss playback notice" : "Stop playback"}
        onClick={() => player.stop()}
      >
        {notice ? <X aria-hidden="true" /> : <Square aria-hidden="true" />}
      </IconButton>
    </div>
  );
}
