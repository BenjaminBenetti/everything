import type { ReadbackProvider } from "@everything/conversation-contracts/readback";
import type { ProviderConnection } from "@everything/provider-contracts";
import { isActiveProvider } from "@everything/provider-contracts/inference";
import { HttpRequestError } from "../../http/model/http-request-error.js";

/** Make the selected billing path clear independently of the chat provider. */
export const readbackConnections: Record<ReadbackProvider, string> = {
  grok: "Grok plan",
  xai: "Grok API · xAI key",
};

/** A previous verification can keep a connection active during a new check. Preview tests speech. */
export function readbackConnectionLabel(
  provider: ReadbackProvider,
  providers: readonly ProviderConnection[],
): string {
  const connection = providers.find((item) => item.provider === provider);
  const status =
    connection?.configured && connection.status === "unverified"
      ? "Check needed"
      : connection?.status === "verified" && isActiveProvider(connection)
        ? "Connected"
        : "unavailable";
  return readbackConnections[provider] + " · " + status;
}

/** Speech failures never change the teammate's model or cause a connection switch. */
export function readbackNotice(error: unknown): string {
  if (error instanceof HttpRequestError) {
    switch (error.code) {
      case "READBACK_ACCESS":
        return "Speech isn’t available on this connection. Check your plan or key permissions.";
      case "READBACK_UNAVAILABLE":
        return "Grok couldn’t provide speech. Try again later.";
      case "READBACK_CONNECTION":
        return "Check your selected Grok connection in Model providers.";
      case "READBACK_VOICE_UNAVAILABLE":
        return "This voice is unavailable. Choose another voice and preview it.";
      case "READBACK_CHANGED":
        return "Voice settings changed. Check them before listening again.";
      case "READBACK_PREVIEW_REQUIRED":
        return "Preview this voice again before saving it.";
      case "READBACK_MISSING":
        return "This reply is no longer available.";
      case "READBACK_TEXT":
        return "This reply couldn’t be prepared for speech.";
    }
    if (error.status === 429)
      return "Speech reached a limit. Wait a moment or check your usage.";
    if (error.status === 401 || error.status === 403)
      return "Sign in again to use speech.";
  }
  return "Couldn’t play audio. Check your connection and try again.";
}
