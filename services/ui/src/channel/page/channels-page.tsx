import { useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import type { Channel } from "@everything/conversation-contracts/channel";
import { useAgents } from "../../agent/component/agent-directory-provider.js";
import { ChannelDirectory } from "../component/channel-directory.js";
import { ChannelChat } from "../component/channel-chat.js";
import { ChannelSettingsDialog } from "../component/channel-settings.js";
import { accessDenied, useChannels } from "../hook/use-channels.js";
import type { ChannelClient } from "../interface/channel-client.js";

/** A top-level directory and a deep link per channel. Neither route selects a teammate chat. */
export function ChannelsPage({ client }: { client: ChannelClient }) {
  const { channelId } = useParams();
  const current = channelId?.toLowerCase();
  const channels = useChannels(client);
  const agents = useAgents();
  const team = useMemo(
    () => new Map(agents.data?.map((agent) => [agent.id, agent])),
    [agents.data],
  );
  const [editing, setEditing] = useState<Channel | null>();
  const { refetch } = agents;
  useEffect(() => {
    // A teammate may have been created in another tab since the directory was cached.
    if (
      channels.data?.some((item) => item.memberIds.some((id) => !team.has(id)))
    )
      void refetch({ cancelRefetch: false });
  }, [team, channels.data, refetch]);

  /** Remember which control opened the settings so keyboard focus returns on dismissal. */
  function edit(channel: Channel | null): void {
    document
      .querySelector("[data-dialog-return]")
      ?.removeAttribute("data-dialog-return");
    if (document.activeElement instanceof HTMLElement)
      document.activeElement.setAttribute("data-dialog-return", "");
    void refetch({ cancelRefetch: false });
    setEditing(channel);
  }
  if (accessDenied(channels.error))
    return (
      <div className="status-panel" role="alert">
        <p>We couldn’t verify access to your channels.</p>
        <a className="text-link" href="/channels">
          Reload channels
        </a>
      </div>
    );
  const directory = (
    <ChannelDirectory
      channels={channels.data}
      team={team}
      current={current}
      failed={channels.isError}
      onRetry={() => void channels.refetch()}
      onCreate={() => edit(null)}
    />
  );
  return (
    <>
      {current ? (
        <div className="channel-layout">
          <ChannelChat
            key={current}
            client={client}
            id={current}
            team={team}
            onEdit={edit}
          />
          {directory}
        </div>
      ) : (
        directory
      )}
      {editing !== undefined && (
        <ChannelSettingsDialog
          client={client}
          channel={editing}
          onClose={() => setEditing(undefined)}
        />
      )}
    </>
  );
}
