import { useId, useLayoutEffect, useState, type ReactElement } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Square, Volume2 } from "lucide-react";
import { Button } from "@everything/ui/button";
import { Dialog } from "@everything/ui/dialog";
import { Select } from "@everything/ui/select";
import { Switch } from "@everything/ui/switch";
import type { Agent } from "@everything/agent-contracts";
import type {
  ReadbackProvider,
  ReadbackSetting,
  ReadbackVoice,
  VoiceSelection,
} from "@everything/conversation-contracts/readback";
import type { ProviderConnection } from "@everything/provider-contracts";
import { isActiveProvider } from "@everything/provider-contracts/inference";
import { HttpRequestError } from "../../http/model/http-request-error.js";
import { ProviderDialog } from "../../provider/component/provider-dialog.js";
import { useProviders } from "../../provider/component/provider-connections-context.js";
import { useSession } from "../../session/component/session-provider.js";
import {
  readbackConnectionLabel,
  readbackConnections,
  readbackNotice,
} from "../model/readback-notice.js";
import {
  usePlayback,
  useReadback,
  useReadbackSettings,
} from "./readback-provider.js";

interface VoiceDialogProps {
  agent: Pick<Agent, "id" | "name">;
  onClose: () => void;
}

/** A separate save keeps editing a voice independent of unsaved profile or model changes. */
export function VoiceRow({
  agentId,
  onOpen,
  disabled,
  focus,
}: {
  agentId: string;
  onOpen: () => void;
  disabled: boolean;
  focus: boolean;
}) {
  const settings = useReadbackSettings();
  const saved = settings.data?.find((item) => item.agentId === agentId);
  const summary = settings.isPending
    ? "Loading voice settings…"
    : settings.isError
      ? "Couldn’t load settings. Try again"
      : saved
        ? saved.voiceName + " · " + readbackConnections[saved.provider]
        : "Choose a Grok voice";
  return (
    <Button
      variant="text"
      className="teammate-inference-summary readback-row"
      onClick={onOpen}
      aria-haspopup="dialog"
      disabled={disabled}
      autoFocus={focus}
    >
      <span className="teammate-inference-title">Voice</span>
      <span className="teammate-inference-selection">
        <span className="teammate-inference-value">{summary}</span>
      </span>
      <ChevronRight aria-hidden="true" className="teammate-inference-chevron" />
    </Button>
  );
}

/** Edit the saved voice separately from the teammate's draft model selection. */
export function VoiceDialog({ agent, onClose }: VoiceDialogProps) {
  const settings = useReadbackSettings();
  const providers = useProviders();
  const { player } = useReadback();
  useLayoutEffect(() => {
    player.stop();
    return () => player.stop();
  }, [player]);
  const failed = settings.isError || providers.isError;
  const pending =
    failed || !settings.data || !providers.data ? (
      <Dialog title="Voice" description={agent.name} onClose={onClose}>
        {failed ? (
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
          <p role="status">Loading voice settings…</p>
        )}
      </Dialog>
    ) : null;
  // Keep an existing form mounted through a failed metadata refresh. Reinitializing it could
  // select a different sole connection when the server comes back.
  if (!settings.data || !providers.data) return pending;
  return (
    <VoiceForm
      agent={agent}
      onClose={onClose}
      saved={settings.data.find((item) => item.agentId === agent.id)}
      providers={providers.data}
      pending={pending}
    />
  );
}

/** Pick a sole available connection once. A later refresh or disconnect can never switch billing. */
function VoiceForm({
  agent,
  onClose,
  saved,
  providers,
  pending,
}: VoiceDialogProps & {
  saved: ReadbackSetting | undefined;
  providers: readonly ProviderConnection[];
  pending: ReactElement | null;
}) {
  const available = providers
    .filter(isActiveProvider)
    .flatMap(({ provider }) =>
      provider === "grok" || provider === "xai" ? [provider] : [],
    );
  const [initial] = useState(saved);
  const [sole] = useState(available.length === 1 ? available[0] : undefined);
  const [choice, setProvider] = useState(initial?.provider);
  // A saved or explicitly chosen connection wins. Two active options always require a choice.
  const provider = choice ?? (available.length > 1 ? undefined : sole);
  const [voiceId, setVoiceId] = useState(initial?.voiceId ?? "");
  const optedIn = initial?.rewriteActions === true;
  const [rewriteActions, setRewriteActions] = useState(optedIn);
  const [sample, setSample] = useState<VoiceSelection | null>(null);
  const [connecting, setConnecting] = useState(false);
  const { client, player } = useReadback();
  const playback = usePlayback();
  const { profile } = useSession();
  const cache = useQueryClient();
  const id = useId();
  const connected = !pending && !!provider && available.includes(provider);
  const voices = useQuery({
    queryKey: ["readback", profile?.subject, "voices", provider],
    enabled: connected && !connecting,
    queryFn: ({ signal }) => client.voices(provider!, signal),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const selected = voices.data?.find((item) => item.id === voiceId);
  const previewing = playback.mode === "preview";
  const previewed =
    sample?.provider === provider && sample?.voiceId === voiceId;
  const sameConnection = !!initial && initial.provider === provider;
  const same = sameConnection && initial.voiceId === voiceId;
  const changed = initial?.revision !== saved?.revision;
  const save = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: (voice: ReadbackVoice | null) =>
      client.save(agent.id, initial?.revision ?? null, voice),
    onError: (error) => {
      if (
        error instanceof HttpRequestError &&
        error.code === "READBACK_PREVIEW_REQUIRED"
      )
        setSample(null);
    },
    onSuccess: async () => {
      await cache.invalidateQueries({
        queryKey: ["readback", profile?.subject, "settings"],
      });
      onClose();
    },
  });
  const busy = save.isPending;
  useLayoutEffect(() => {
    if (!connected || changed) {
      player.stop();
      setSample(null);
    }
  }, [player, connected, changed]);

  /** Choosing another connection or voice invalidates the last sample immediately. */
  function choose(next: ReadbackProvider | undefined, voice: string): void {
    player.stop();
    setProvider(next);
    setVoiceId(voice);
    setSample(null);
    save.reset();
  }

  function preview(): void {
    if (previewing) {
      player.stop();
      return;
    }
    if (!connected || !provider || !selected) return;
    save.reset();
    setSample(null);
    const request = { provider, voiceId };
    player.play({ request, onPreview: () => setSample(request) });
  }

  /** Dialog changes never submit the surrounding teammate profile. */
  function persist(voice: ReadbackVoice | null): void {
    player.stop();
    save.mutate(voice);
  }

  if (pending) return pending;
  if (connecting)
    return <ProviderDialog onClose={() => setConnecting(false)} />;
  const canSave =
    !busy &&
    !changed &&
    (same
      ? rewriteActions !== optedIn
      : connected &&
        !!selected &&
        !voices.isError &&
        (sameConnection || previewed));
  const connections =
    provider && !connected ? [provider, ...available] : available;
  const problem = save.error ? readbackNotice(save.error) : playback.notice;
  return (
    <Dialog
      title="Voice"
      description={
        "Choose the AI voice for " +
        agent.name +
        " in direct messages and channels."
      }
      className="readback-dialog"
      onClose={onClose}
      dismissible={!busy}
      footer={
        <div className="dialog-actions readback-actions">
          {initial && (
            <Button
              variant="danger-quiet"
              disabled={busy || changed}
              onClick={() => persist(null)}
            >
              Remove voice
            </Button>
          )}
          <Button variant="light" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            disabled={!canSave}
            onClick={() =>
              provider && persist({ provider, voiceId, rewriteActions })
            }
          >
            {busy ? "Saving…" : "Save voice"}
          </Button>
        </div>
      }
    >
      <div className="readback-setup">
        <p className="readback-usage">
          Playing a reply sends its text to Grok, even if a different provider
          wrote it. Previews and playback may use your plan or incur API
          charges.
        </p>
        {connections.length > 0 && (
          <div className="field">
            {provider && connections.length === 1 ? (
              <p role="status">
                {readbackConnectionLabel(provider, providers)}
              </p>
            ) : (
              <>
                <label htmlFor={id + "-connection"}>Grok connection</label>
                <Select
                  id={id + "-connection"}
                  label="Grok connection"
                  value={provider ?? ""}
                  placeholder="Choose a connection"
                  disabled={busy}
                  options={connections.map((value) => ({
                    value,
                    label:
                      value === provider
                        ? readbackConnectionLabel(value, providers)
                        : readbackConnections[value],
                    disabled: !available.includes(value),
                  }))}
                  onValueChange={(value) =>
                    choose(
                      available.find((item) => item === value),
                      "",
                    )
                  }
                />
              </>
            )}
            {connected && provider === "xai" && (
              <small>API usage is billed separately from a Grok plan.</small>
            )}
          </div>
        )}
        {(!available.length ||
          (provider && !connected) ||
          voices.isError ||
          problem) && (
          <div className="readback-help">
            {!available.length ? (
              <p>Connect Grok or Grok API to choose a voice.</p>
            ) : provider && !connected ? (
              <p>
                The selected connection is unavailable. Reconnect it or choose
                another connection.
              </p>
            ) : null}
            <Button
              variant="text"
              onClick={() => {
                player.stop();
                setConnecting(true);
              }}
            >
              Model providers
            </Button>
          </div>
        )}
        {connected &&
          (voices.isError ? (
            <div role="alert" className="readback-help">
              <p>{readbackNotice(voices.error)}</p>
              <Button variant="light" onClick={() => void voices.refetch()}>
                Try again
              </Button>
            </div>
          ) : (
            <div className="field">
              <label htmlFor={id + "-voice"}>Voice</label>
              <div className="readback-voice">
                <Select
                  id={id + "-voice"}
                  label="Voice"
                  value={selected?.id ?? ""}
                  placeholder={
                    voices.isPending ? "Loading voices…" : "Choose a voice"
                  }
                  options={(voices.data ?? []).map((item) => ({
                    value: item.id,
                    label:
                      item.name + (item.language ? " · " + item.language : ""),
                  }))}
                  disabled={busy || !voices.data?.length}
                  onValueChange={(value) => choose(provider, value)}
                />
                <Button
                  variant="light"
                  disabled={busy || !selected || changed}
                  onClick={preview}
                >
                  {previewing ? (
                    <>
                      <Square aria-hidden="true" />
                      Stop preview
                    </>
                  ) : (
                    <>
                      <Volume2 aria-hidden="true" />
                      Preview
                    </>
                  )}
                </Button>
              </div>
              {voices.data && !voices.data.length ? (
                <div className="readback-help">
                  <small role="status">
                    No voices are available on this connection.
                  </small>
                  <Button variant="light" onClick={() => void voices.refetch()}>
                    Try again
                  </Button>
                </div>
              ) : !!voiceId && voices.data && !selected ? (
                <small role="alert">
                  This voice is no longer listed. Choose another voice.
                </small>
              ) : (
                !same && (
                  <small role="status">
                    {previewed
                      ? "Preview ready. Save this voice to use it in chat."
                      : sameConnection
                        ? "Preview is optional on your saved connection."
                        : initial
                          ? "Preview this voice before changing connections."
                          : "Preview this voice before saving it."}
                  </small>
                )
              )}
              {previewing && playback.phase === "blocked" && (
                <Button variant="light" onClick={() => player.resume()}>
                  Tap to resume
                </Button>
              )}
            </div>
          ))}
        <Switch
          label="Rewrite actions in first person"
          checked={rewriteActions}
          onChange={setRewriteActions}
          disabled={busy || changed}
          description="When off, playback skips text between single asterisks. When on, *waves* becomes “I wave.” A separate request to this teammate’s saved model may count toward usage."
        />
        {changed && !busy && (
          <p role="alert" className="form-error">
            Voice settings changed. Reopen Voice to see them.
          </p>
        )}
        {problem && (
          <p role="alert" className="form-error">
            {problem}
          </p>
        )}
      </div>
    </Dialog>
  );
}
