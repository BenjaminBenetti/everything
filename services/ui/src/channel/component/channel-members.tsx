import type { Agent } from "@everything/agent-contracts";
import { TeammateAvatar } from "../../agent/component/teammate-avatar.js";

/** Give the full roster a readable name even when only a few avatars fit. */
export function memberNames(
  ids: readonly string[],
  team: ReadonlyMap<string, Agent>,
): string {
  return ids.map((id) => team.get(id)?.name ?? "Teammate").join(", ");
}

/** Small avatar group and a text equivalent for each directory entry and the active channel. */
export function ChannelMembers({
  ids,
  team,
}: {
  ids: readonly string[];
  team: ReadonlyMap<string, Agent>;
}) {
  if (!ids.length) return <span className="channel-members">No teammates</span>;
  const names = memberNames(ids, team);
  return (
    <span className="channel-members" title={names}>
      <span className="channel-avatars" aria-hidden="true">
        {ids.slice(0, 3).map((id) => {
          const member = team.get(id);
          return (
            member && (
              <TeammateAvatar key={id} avatarId={member.avatarId} small />
            )
          );
        })}
      </span>
      <span className="channel-members-text">
        {ids.length > 3 ? (
          <>
            {ids.length} teammates
            <span className="sr-only"> including {names}</span>
          </>
        ) : (
          names
        )}
      </span>
    </span>
  );
}
