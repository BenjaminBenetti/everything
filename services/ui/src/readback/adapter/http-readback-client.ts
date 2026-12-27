import {
  readbackLimits,
  type GrokVoice,
  type ListeningTarget,
  type ReadbackMessage,
  type ReadbackProvider,
  type ReadbackSetting,
  type ReadbackVoice,
  type VoiceSelection,
} from "@everything/conversation-contracts/readback";
import type { JsonTransport } from "../../http/interface/json-transport.js";
import type { DownloadTransport } from "../../http/interface/binary-transport.js";
import type {
  AudioPart,
  ReadbackClient,
} from "../interface/readback-client.js";

const base = "/v1/readback";

/** Share the browser's authenticated transport. No provider addresses or keys enter the client. */
export class HttpReadbackClient implements ReadbackClient {
  constructor(private readonly transport: JsonTransport & DownloadTransport) {}

  /** A reservation alone is inert. Never pass the saved settings or chat content through to it. */
  async reserve(target: ListeningTarget, signal: AbortSignal): Promise<string> {
    const { id } = await this.transport.request<{ id: string }>(
      base + "/listening",
      {
        method: "POST",
        body: JSON.stringify(target),
        signal,
      },
    );
    if (
      typeof id !== "string" ||
      !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)
    )
      throw new Error("Invalid listening reservation");
    return id;
  }

  /** Start or extend only this activation. This request never asks for speech. */
  renew(id: string, signal: AbortSignal): Promise<void> {
    return this.transport.request(
      base + "/listening/" + encodeURIComponent(id),
      {
        method: "PUT",
        signal,
      },
    );
  }

  /** Let a best-effort stop outlive page teardown. The server also expires lost clients. */
  revoke(id: string, signal: AbortSignal): Promise<void> {
    return this.transport.request(
      base + "/listening/" + encodeURIComponent(id),
      {
        method: "DELETE",
        keepalive: true,
        signal,
      },
    );
  }

  /** Local settings are distinct from the on-demand catalog. */
  async settings(signal: AbortSignal) {
    const result = await this.transport.request<{
      settings: ReadbackSetting[];
    }>(base + "/settings", { signal });
    return result.settings;
  }

  /** Save only voice preferences, preserving the teammate's profile and chat settings. */
  save(
    agentId: string,
    revision: string | null,
    voice: ReadbackVoice | null,
  ): Promise<void> {
    return this.transport.request(
      base + "/settings/" + encodeURIComponent(agentId),
      {
        method: "PUT",
        body: JSON.stringify({ revision, voice }),
      },
    );
  }

  /** List only on the selected connection. */
  async voices(provider: ReadbackProvider, signal: AbortSignal) {
    const result = await this.transport.request<{ voices: GrokVoice[] }>(
      base + "/voices/" + provider,
      { signal },
    );
    return result.voices;
  }

  /** Bound the entire request, including a stalled stream on browsers without AbortSignal.any. */
  async audio(
    request: ReadbackMessage | VoiceSelection,
    signal: AbortSignal,
  ): Promise<AudioPart | null> {
    signal.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, 55_000);
    try {
      return await this.download(request, controller.signal);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }

  /** Keep one MP3 in memory. Never put audio in the query cache or prefetch another part. */
  private async download(
    request: ReadbackMessage | VoiceSelection,
    signal: AbortSignal,
  ): Promise<AudioPart | null> {
    const message = "messageId" in request;
    const response = await this.transport.download(
      base + (message ? "/messages" : "/preview"),
      {
        method: "POST",
        body: JSON.stringify(request),
        signal,
      },
      "audio/mpeg",
    );
    if (message && response.status === 204) return null;
    const count = message ? response.headers.get("x-readback-parts") : "1";
    const parts = Number(count);
    const length = response.headers.get("content-length");
    const limit = message
      ? readbackLimits.audioBytes
      : readbackLimits.previewBytes;
    const reader = response.body?.getReader();
    const cancel = () => void reader?.cancel().catch(() => {});
    signal.addEventListener("abort", cancel, { once: true });
    try {
      signal.throwIfAborted();
      if (
        !reader ||
        response.status !== 200 ||
        response.headers.get("content-type")?.split(";")[0] !== "audio/mpeg" ||
        !count ||
        !/^[1-9]\d*$/.test(count) ||
        parts > readbackLimits.parts ||
        (message && parts <= request.part) ||
        (length !== null && (!/^\d+$/.test(length) || Number(length) > limit))
      )
        throw new Error("Invalid audio");
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        size += value.byteLength;
        if (size > limit || chunks.length >= 16384)
          throw new Error("Audio is too large");
        chunks.push(value);
      }
      if (
        !size ||
        (length !== null &&
          !response.headers.has("content-encoding") &&
          Number(length) !== size)
      )
        throw new Error("Incomplete audio");
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { bytes: bytes.buffer, parts };
    } finally {
      signal.removeEventListener("abort", cancel);
      cancel();
    }
  }
}
