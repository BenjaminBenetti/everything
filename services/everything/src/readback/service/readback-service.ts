import type {
  ReadbackMessage,
  ReadbackProvider,
  ReadbackSetting,
  ReadbackVoice,
  VoiceSelection,
} from "@everything/conversation-contracts/readback";
import type { ChannelMessageRepository } from "../../channel/interface/channel-message-repository.js";
import type { MessageRepository } from "../../conversation/interface/message-repository.js";
import {
  PreviewRequiredError,
  ReadbackChangedError,
  ReadbackLimitError,
  ReadbackMissingError,
  ReadbackTextError,
  SpeechUnavailableError,
} from "../error/readback-errors.js";
import type { GrokSpeech } from "../interface/grok-speech.js";
import type { ListeningOperations } from "../interface/listening.js";
import type { ReadbackOperations } from "../interface/readback-operations.js";
import type { ReadbackStore } from "../interface/readback-repository.js";
import type { ReadbackAudio } from "../model/readback.js";
import { speechParts } from "../model/speech-text.js";

/** A short-lived proof of a working voice. No credential, audio, or chat content is retained. */
interface Preview extends VoiceSelection {
  readonly voiceName: string;
  readonly expires: number;
}

/** Resolve the message and its speaker at the owner boundary before accessing a connection. */
export class ReadbackService implements ReadbackOperations {
  private readonly previews = new Map<string, Preview>();
  private readonly active = new Set<string>();
  private readonly recent = new Map<string, number>();
  private listing = 0;

  /** Read only the two published message logs, never runtime sessions or attachments. */
  constructor(
    private readonly store: ReadbackStore,
    private readonly direct: Pick<MessageRepository, "getById">,
    private readonly channels: Pick<ChannelMessageRepository, "getById">,
    private readonly speech: GrokSpeech,
    readonly listening: ListeningOperations,
  ) {}

  // ===========================================
  // Voice selection
  // ===========================================

  /** A preview must never authorize a different connection restored from a backup. */
  async drain(): Promise<void> {
    this.listening.clear();
    this.previews.clear();
    this.recent.clear();
    await this.speech.drain();
  }

  /** Loading settings never contacts Grok. */
  async settings(ownerId: string): Promise<ReadbackSetting[]> {
    return (await this.store.list({ ownerId })).map(
      ({ id, provider, voiceId, voiceName, skipActions, revision }) => ({
        agentId: id,
        provider,
        voiceId,
        voiceName,
        skipActions,
        revision,
      }),
    );
  }

  /** Saving a new voice requires a successful preview. Editing Skip actions never incurs another charge. */
  async save(
    ownerId: string,
    agentId: string,
    revision: string | null,
    voice: ReadbackVoice | null,
  ): Promise<void> {
    if (!voice) return this.store.set({ ownerId }, agentId, revision, null);
    const saved = await this.store.getById({ ownerId }, agentId);
    const preview = this.previews.get(ownerId);
    const name =
      saved?.provider === voice.provider && saved.voiceId === voice.voiceId
        ? saved.voiceName
        : preview &&
            preview.expires > Date.now() &&
            preview.provider === voice.provider &&
            preview.voiceId === voice.voiceId
          ? preview.voiceName
          : undefined;
    if (!name) throw new PreviewRequiredError();
    await this.store.set({ ownerId }, agentId, revision, {
      ...voice,
      voiceName: name,
    });
  }

  /** Read only the catalog explicitly chosen in the editor. */
  async voices(
    ownerId: string,
    provider: ReadbackProvider,
    signal: AbortSignal,
  ) {
    if (this.listing >= 8) throw new ReadbackLimitError();
    this.listing++;
    try {
      return await this.speech.voices(ownerId, provider, signal);
    } finally {
      this.listing--;
    }
  }

  /** A preview is a user-triggered synthesis of fixed text. */
  preview(
    ownerId: string,
    voice: VoiceSelection,
    signal: AbortSignal,
  ): Promise<Buffer> {
    return this.admit(ownerId, signal, async () => {
      this.reserve([ownerId, voice.provider, voice.voiceId]);
      this.previews.delete(ownerId);
      const { audio, voiceName } = await this.speech.speak(
        ownerId,
        voice,
        undefined,
        signal,
      );
      if (signal.aborted) throw new SpeechUnavailableError();
      if (this.previews.size >= 128)
        this.previews.delete(this.previews.keys().next().value!);
      this.previews.set(ownerId, {
        ...voice,
        voiceName,
        expires: Date.now() + 10 * 60_000,
      });
      return audio;
    });
  }

  // ===========================================
  // Saved replies
  // ===========================================

  /** A changed voice stops the queue, including between parts of a long reply. */
  message(
    ownerId: string,
    request: ReadbackMessage,
    signal: AbortSignal,
  ): Promise<ReadbackAudio | null> {
    return this.admit(ownerId, signal, async () => {
      const { agentId, text } = await this.reply(ownerId, request);
      const setting = await this.store.getById({ ownerId }, agentId);
      if (!setting || setting.revision !== request.revision)
        throw new ReadbackChangedError();
      const parts = speechParts(text, setting.skipActions);
      if (!parts.length) return null;
      const part = parts[request.part];
      if (!part) throw new ReadbackTextError();
      this.reserve([ownerId, request.messageId.toLowerCase(), request.part]);
      const { audio } = await this.speech.speak(
        ownerId,
        setting,
        part,
        signal,
        async () => {
          // A reset, deletion or change of connection can race a slow provider catalog.
          const current = await this.reply(ownerId, request);
          if (current.agentId !== agentId || current.text !== text)
            throw new ReadbackMissingError();
          if (
            (await this.store.getById({ ownerId }, agentId))?.revision !==
            request.revision
          )
            throw new ReadbackChangedError();
        },
      );
      return { audio, parts: parts.length };
    });
  }

  /** Suppress rapid duplicates across windows, including explicit preview clicks. Retain no audio or text. */
  private reserve(operation: readonly (string | number)[]): void {
    const key = JSON.stringify(operation);
    const now = Date.now();
    for (const [id, expires] of this.recent)
      if (expires <= now) this.recent.delete(id);
    if (this.recent.has(key) || this.recent.size >= 256)
      throw new ReadbackLimitError();
    this.recent.set(key, now + 2000);
  }

  /** A channel sender comes from the durable publication. DM scope includes both owner and teammate. */
  private async reply(ownerId: string, request: ReadbackMessage) {
    if ("channelId" in request) {
      const post = await this.channels.getById(
        { ownerId, channelId: request.channelId },
        request.messageId,
      );
      if (!post?.sender) throw new ReadbackMissingError();
      return { agentId: post.sender.id, text: post.text };
    }
    const { agentId, messageId } = request;
    const message = await this.direct.getById({ ownerId, agentId }, messageId);
    if (message?.role !== "assistant") throw new ReadbackMissingError();
    return { agentId, text: message.text };
  }

  /** Leave queueing to the visible player. Never start a paid request for a waiting client. */
  private async admit<T>(
    ownerId: string,
    signal: AbortSignal,
    work: () => Promise<T>,
  ): Promise<T> {
    if (signal.aborted) throw new SpeechUnavailableError();
    if (this.active.has(ownerId) || this.active.size >= 4)
      throw new ReadbackLimitError();
    this.active.add(ownerId);
    try {
      const result = await work();
      if (signal.aborted) throw new SpeechUnavailableError();
      return result;
    } finally {
      this.active.delete(ownerId);
    }
  }
}
