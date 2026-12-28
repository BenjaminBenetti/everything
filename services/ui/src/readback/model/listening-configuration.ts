import type { Agent } from "@everything/agent-contracts";
import type { ReadbackSetting } from "@everything/conversation-contracts/readback";
import type { ProviderConnection } from "@everything/provider-contracts";

/** The route identifies the preference. A channel's current membership also pins its use. */
export type ReadbackScope =
  | { agentId: string }
  | { channelId: string; revision: string; memberIds: readonly string[] };

/** Compare the choices that can affect usage, ignoring unrelated voices and routine verification times. */
export function listeningConfiguration(
  scope: ReadbackScope,
  voices: ReadonlyMap<string, ReadbackSetting>,
  connections: ReadonlyMap<string, Pick<ProviderConnection, "account">>,
  team: ReadonlyMap<string, Pick<Agent, "inference">>,
): string {
  const members = "memberIds" in scope ? scope.memberIds : [scope.agentId];
  return JSON.stringify([
    "revision" in scope ? scope.revision : null,
    members.map((id) => {
      const voice = voices.get(id);
      if (!voice) return [id];
      const model = voice.rewriteActions ? team.get(id)?.inference : null;
      return [
        id,
        voice.revision,
        voice.provider,
        voice.voiceId,
        connections.get(voice.provider)?.account,
        voice.rewriteActions,
        model?.provider,
        model?.model,
      ];
    }),
  ]);
}
