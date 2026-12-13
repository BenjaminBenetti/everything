import { contentText } from "@earendil-works/pi-ai";
import {
  convertToLlm,
  serializeConversation,
  type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";

type Messages = SessionBeforeCompactEvent["preparation"]["messagesToSummarize"];

/** Pack chronological source, keeping calls with their results when the group fits.
 * Split oversized groups on UTF-8 boundaries, including previous checkpoints and tool output.
 * Reject a plan that cannot cover the whole source before sending its first request.
 */
export function compactionChunks(
  messages: Messages,
  previousSummary: string | undefined,
  maxBytes: number,
  requestsLeft: number,
): string[] {
  const tooLarge = () => new Error("Summary source exceeds the chunk budget");
  if (maxBytes < 256 || requestsLeft < 1) throw tooLarge();
  const groups: string[] = [];
  let group: string[] = [];
  let total = 0;
  function append(text: string) {
    total += Buffer.byteLength(text) + 2;
    if (total > maxBytes * requestsLeft) throw tooLarge();
    group.push(text);
  }
  function flush() {
    if (group.length) groups.push(group.join("\n\n"));
    group = [];
  }
  if (previousSummary) append(`[Previous checkpoint]: ${previousSummary}`);
  for (const message of convertToLlm(messages)) {
    // Pi's ordinary serializer clips long tool results. Partition the full text on recovery.
    if (message.role === "toolResult") {
      append(
        `[Tool result for ${message.toolName}]: ${contentText(message.content)}`,
      );
    } else {
      flush();
      const text = serializeConversation([message]);
      if (text) append(text);
    }
  }
  flush();

  const target = Math.min(maxBytes, Math.max(4096, Math.ceil(total / 2)));
  const chunks: string[] = [];
  let pending = "";
  let pendingBytes = 0;
  function emit(text: string) {
    if (chunks.length >= requestsLeft) throw tooLarge();
    chunks.push(text);
  }
  for (const text of groups) {
    const size = Buffer.byteLength(text);
    if (pending && pendingBytes + 2 + size <= target) {
      pending += "\n\n" + text;
      pendingBytes += 2 + size;
      continue;
    }
    if (pending) emit(pending);
    let bytes = Buffer.from(text);
    while (bytes.length > target) {
      let cut = target;
      while ((bytes[cut]! & 0xc0) === 0x80) cut--;
      const newline = bytes.subarray(0, cut).lastIndexOf(10);
      if (newline >= cut / 2) cut = newline + 1;
      emit(bytes.toString("utf8", 0, cut));
      bytes = bytes.subarray(cut);
    }
    pending = bytes.toString();
    pendingBytes = bytes.length;
  }
  if (pending) emit(pending);
  if (!chunks.length) throw new Error("Summary source has no text");
  return chunks;
}
