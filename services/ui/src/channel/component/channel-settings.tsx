import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { Trash2 } from "lucide-react";
import {
  channelLimits,
  type Channel,
} from "@everything/conversation-contracts/channel";
import { Button } from "@everything/ui/button";
import { ConfirmationDialog } from "@everything/ui/confirmation-dialog";
import { Dialog } from "@everything/ui/dialog";
import { SearchInput } from "@everything/ui/search-input";
import { useAgents } from "../../agent/component/agent-directory-provider.js";
import { TeammateAvatar } from "../../agent/component/teammate-avatar.js";
import { HttpRequestError } from "../../http/model/http-request-error.js";
import { useWorkspaceDialogs } from "../../workspace/component/workspace-dialogs.js";
import { useChannelChanges } from "../hook/use-channels.js";
import type { ChannelClient } from "../interface/channel-client.js";

/** Map known failures to actions without echoing any untrusted response text. */
function describeError(error: Error | null): string {
  if (!error) return "";
  if (error instanceof HttpRequestError) {
    if (error.code === "CHANNEL_CHANGED")
      return "Channel settings changed in another tab. Close settings and open them again to review the changes.";
    if (error.code === "AGENT_NOT_FOUND")
      return "A selected teammate is unavailable. Close this dialog and choose again.";
    if (error.code === "CHANNEL_NOT_FOUND")
      return "This channel is no longer available.";
    return error.message;
  }
  return "We couldn’t confirm the change. Check your channels before trying again.";
}

/** Keep edits tied to the version opened, even when a background refresh changes the directory. */
export function ChannelSettingsDialog({
  client,
  channel,
  onClose,
}: {
  client: ChannelClient;
  channel: Channel | null;
  onClose: () => void;
}) {
  const agents = useAgents();
  const { open } = useWorkspaceDialogs();
  const navigate = useNavigate();
  const change = useChannelChanges(client);
  const [name, setName] = useState(channel?.name ?? "");
  const [members, setMembers] = useState<readonly string[]>(
    channel?.memberIds ?? [],
  );
  const [limit, setLimit] = useState(
    String(channel?.followUpLimit ?? channelLimits.defaultFollowUpLimit),
  );
  const [search, setSearch] = useState("");
  const [confirming, setConfirming] = useState(false);
  const roster = agents.data ?? [];
  const query = search.trim().toLocaleLowerCase();
  const visible = roster.filter((agent) =>
    agent.name.toLocaleLowerCase().includes(query),
  );
  const selected = new Set(members);
  const missing = members.some(
    (id) => !roster.some((agent) => agent.id === id),
  );
  const pending = change.isPending;
  const error = describeError(change.error);
  const validLimit =
    /^\d+$/.test(limit) && Number(limit) <= channelLimits.maxFollowUpLimit;
  const ready =
    !!name.trim() && validLimit && !!members.length && !missing && !pending;

  /** Preserve existing membership order and append each new member once. */
  function toggle(id: string): void {
    setMembers((current) =>
      current.includes(id)
        ? current.filter((member) => member !== id)
        : [...current, id],
    );
  }

  /** Only move to a channel after the server has saved it. */
  function save(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!ready) return;
    change.mutate(
      {
        kind: "save",
        channel,
        settings: {
          name: name.trim(),
          memberIds: members,
          followUpLimit: Number(limit),
        },
      },
      {
        onSuccess: (saved) => {
          onClose();
          if (!channel && saved) void navigate(`/channels/${saved.id}`);
        },
      },
    );
  }

  if (confirming && channel)
    return (
      <ConfirmationDialog
        title={`Delete “${channel.name}”?`}
        description="This stops replies and permanently deletes this channel and its messages. Your teammates and direct chats stay in place."
        confirmLabel="Delete channel"
        pendingLabel="Deleting…"
        pending={pending}
        error={error}
        onCancel={() => {
          change.reset();
          setConfirming(false);
        }}
        onConfirm={() =>
          change.mutate(
            { kind: "delete", channel },
            {
              onSuccess: () => {
                onClose();
                void navigate("/channels", { replace: true });
              },
            },
          )
        }
      />
    );

  return (
    <Dialog
      title={channel ? "Channel settings" : "New channel"}
      description="Everyone you add can read the full channel history. Each teammate keeps tool calls private and uses their usual workspace."
      className="channel-dialog"
      onClose={onClose}
      dismissible={!pending}
      footer={
        <>
          {error && (
            <p role="alert" className="form-error">
              {error}
            </p>
          )}
          <div className="dialog-actions">
            {channel && (
              <Button
                variant="danger-quiet"
                disabled={pending}
                onClick={() => {
                  change.reset();
                  setConfirming(true);
                }}
                aria-label="Delete channel"
                title="Delete channel"
              >
                <Trash2 aria-hidden="true" />
                <span>Delete channel</span>
              </Button>
            )}
            <Button variant="light" disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" form="channel-settings" disabled={!ready}>
              {pending
                ? "Saving…"
                : channel
                  ? "Save changes"
                  : "Create channel"}
            </Button>
          </div>
        </>
      }
    >
      <form id="channel-settings" onSubmit={save}>
        <label className="field">
          Channel name
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={channelLimits.nameLength}
            placeholder="Project planning"
            autoComplete="off"
            required
            disabled={pending}
          />
        </label>
        <fieldset className="channel-roster" disabled={pending}>
          <legend>
            Teammates{" "}
            <span>
              {members.length
                ? `${members.length} selected`
                : "Choose at least one"}
            </span>
          </legend>
          {agents.isPending ? (
            <p role="status">Loading your team…</p>
          ) : agents.isError ? (
            <p role="alert">
              We couldn’t load your team.{" "}
              <button
                type="button"
                className="text-link"
                onClick={() => void agents.refetch()}
              >
                Try again
              </button>
            </p>
          ) : !roster.length ? (
            <p>
              Create a teammate to add to your channel.{" "}
              <button
                type="button"
                className="text-link"
                onClick={() => {
                  onClose();
                  open({ kind: "editor" });
                }}
              >
                New teammate
              </button>
            </p>
          ) : (
            <>
              {(roster.length > 5 || search) && (
                <SearchInput
                  label="Find teammates"
                  placeholder="Find a teammate…"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") event.preventDefault();
                  }}
                />
              )}
              <div className="channel-options">
                {visible.map((agent) => (
                  <label key={agent.id}>
                    <input
                      type="checkbox"
                      checked={selected.has(agent.id)}
                      onChange={() => toggle(agent.id)}
                    />
                    <TeammateAvatar avatarId={agent.avatarId} small />
                    <span>{agent.name}</span>
                    {!agent.inference && <small>No model selected</small>}
                  </label>
                ))}
                {!visible.length && <p role="status">No matching teammates.</p>}
              </div>
              {missing && (
                <p role="alert">
                  A teammate is unavailable. Reopen settings to refresh your
                  team.
                </p>
              )}
            </>
          )}
        </fieldset>
        <div className="field channel-budget">
          <label htmlFor="follow-up-limit">
            Follow-up rounds <span>0–{channelLimits.maxFollowUpLimit}</span>
          </label>
          <input
            id="follow-up-limit"
            type="number"
            min={0}
            max={channelLimits.maxFollowUpLimit}
            step={1}
            required
            disabled={pending}
            value={limit}
            inputMode="numeric"
            aria-describedby="follow-up-help"
            aria-invalid={!validLimit}
            onChange={(event) => setLimit(event.target.value)}
          />
          <small id="follow-up-help">
            Each message you send gives everyone a turn. After that, teammates
            with new replies from others get one turn per round. Set 0 to skip
            follow-ups. More rounds can increase model costs.
          </small>
          {!validLimit && (
            <p role="alert" className="form-error">
              Enter a whole number from 0 to {channelLimits.maxFollowUpLimit}.
            </p>
          )}
        </div>
        {channel && (
          <p className="channel-settings-note">
            Saving changes stops any replies in progress.
          </p>
        )}
      </form>
    </Dialog>
  );
}
