import { useEffect, useRef, useState } from "react";
import { ChevronRight, Hash, Plus } from "lucide-react";
import { Link } from "react-router-dom";
import type { Agent } from "@everything/agent-contracts";
import type { Channel } from "@everything/conversation-contracts/channel";
import { Button, IconButton } from "@everything/ui/button";
import { SearchInput } from "@everything/ui/search-input";
import { PageHeading } from "../../workspace/component/page-heading.js";
import { ChannelMembers, memberNames } from "./channel-members.js";

/** Search all owned channels by name or teammate, both on the directory and beside a wide chat. */
export function ChannelDirectory({
  channels,
  team,
  current,
  failed,
  onRetry,
  onCreate,
}: {
  channels: readonly Channel[] | undefined;
  team: ReadonlyMap<string, Agent>;
  current: string | undefined;
  failed: boolean;
  onRetry: () => void;
  onCreate: () => void;
}) {
  const [search, setSearch] = useState("");
  const term = search.trim().toLocaleLowerCase();
  const results = channels?.filter(
    (item) =>
      !term ||
      `${item.name} ${memberNames(item.memberIds, team)}`
        .toLocaleLowerCase()
        .includes(term),
  );
  const active = useRef<HTMLAnchorElement>(null);
  const selected = channels?.find((item) => item.id === current);
  useEffect(() => {
    active.current?.scrollIntoView({ block: "nearest" });
  }, [selected?.id]);
  return (
    <div
      className={current ? "channel-switcher" : "content-inner channels-index"}
    >
      {current ? (
        <div className="channel-switcher-heading">
          <h2>Channels</h2>
          <IconButton label="New channel" onClick={onCreate}>
            <Plus aria-hidden="true" />
          </IconButton>
        </div>
      ) : (
        <PageHeading
          title="Channels"
          description="Bring teammates together in a shared conversation."
          action={
            <Button onClick={onCreate}>
              <Plus aria-hidden="true" />
              New channel
            </Button>
          }
        />
      )}
      {!!channels?.length && (
        <div className="list-tools">
          {!current && (
            <h2 className="section-label">
              All channels <span>{channels.length}</span>
            </h2>
          )}
          <SearchInput
            label="Search channels"
            placeholder="Find a channel…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
      )}
      {failed && (
        <div className="status-panel" role="alert">
          <p>We couldn’t load your channels.</p>
          <Button variant="light" onClick={onRetry}>
            Try again
          </Button>
        </div>
      )}
      {!channels && !failed && <p role="status">Loading channels…</p>}
      {results && results.length > 0 && (
        <nav aria-label="Your channels" className="channel-list">
          {results.map((item) => (
            <Link
              key={item.id}
              to={`/channels/${item.id}`}
              aria-current={current === item.id ? "page" : undefined}
              ref={current === item.id ? active : undefined}
              className="channel-link"
            >
              <span className="channel-mark">
                <Hash aria-hidden="true" />
              </span>
              <span className="channel-link-info">
                <strong>{item.name}</strong>
                {!current && (
                  <ChannelMembers ids={item.memberIds} team={team} />
                )}
              </span>
              {!current && <ChevronRight aria-hidden="true" />}
            </Link>
          ))}
        </nav>
      )}
      {term && !results?.length && (
        <p role="status" className="empty-search">
          No matching channels.
        </p>
      )}
      {channels?.length === 0 && !current && (
        <button className="channel-start" onClick={onCreate}>
          <Hash aria-hidden="true" />
          <strong>Create your first channel</strong>
          <span>Choose a name and add one or more teammates.</span>
        </button>
      )}
    </div>
  );
}
