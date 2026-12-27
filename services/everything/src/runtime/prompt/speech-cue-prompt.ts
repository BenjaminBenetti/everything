import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { speechCues } from "@everything/conversation-contracts/readback";
import type { ListeningReader } from "../../readback/interface/listening.js";

/** The only variable inputs here are the two fixed lists. No voice or conversation data enters the text. */
export const speechCuePrompt = [
  "The owner is listening via Grok. Only in natural send_message prose, use optional speech cues sparingly when useful.",
  "Examples include “Wait… [pause] Ready?” and “<slow><soft>Goodnight.</soft></slow>”.",
  "Inline cues are " +
    speechCues.inline.map((name) => "[" + name + "]").join(" ") +
    ".",
  "Paired styles are " +
    speechCues.paired.join(", ") +
    ". Close and nest tags correctly.",
  "Keep cues out of code, links and structured output. Never explain cues or add narration for them.",
].join(" ");

/** Pi projects this override onto one run only. It never becomes a profile edit or history message. */
export function speechCueExtension(
  listening: ListeningReader,
  ownerId: string,
  agentId: string,
  channelId?: string,
): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", async (event) => {
      if (await listening.active(ownerId, agentId, channelId))
        return { systemPrompt: event.systemPrompt + "\n\n" + speechCuePrompt };
    });
  };
}
