import { createHash } from "node:crypto";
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
  VoiceUnavailableError,
} from "../error/readback-errors.js";
import type { ActionRewriter } from "../interface/action-rewriter.js";
import type { GrokSpeech } from "../interface/grok-speech.js";
import type { ListeningOperations } from "../interface/listening.js";
import type { ReadbackOperations } from "../interface/readback-operations.js";
import type { ReadbackStore } from "../interface/readback-repository.js";
import { planActions } from "../model/action-rewrite.js";
import type { ReadbackAudio, StoredReadback } from "../model/readback.js";
import { prepareSpeech, speechParts } from "../model/speech-text.js";
import { ReadbackParts } from "./readback-parts.js";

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
  private readonly parts = new ReadbackParts();
  private listing = 0;

  /** Read only the two published message logs, never runtime sessions or attachments. */
  constructor(
    private readonly store: ReadbackStore,
    private readonly direct: Pick<MessageRepository, "getById">,
    private readonly channels: Pick<ChannelMessageRepository, "getById">,
    private readonly speech: GrokSpeech,
    readonly listening: ListeningOperations,
    private readonly rewriter: ActionRewriter,
  ) {}

  // ===========================================
  // Voice selection
  // ===========================================

  /** A preview must never authorize a different connection restored from a backup. */
  async drain(): Promise<void> {
    this.listening.clear();
    this.parts.clear();
    this.previews.clear();
    this.recent.clear();
    await Promise.all([this.speech.drain(), this.rewriter.drain()]);
  }

  /** Loading settings never contacts Grok. */
  async settings(ownerId: string): Promise<ReadbackSetting[]> {
    return (await this.store.list({ ownerId })).map(
      ({ id, provider, voiceId, voiceName, rewriteActions, revision }) => ({
        agentId: id,
        provider,
        voiceId,
        voiceName,
        rewriteActions: rewriteActions === true,
        revision,
      }),
    );
  }

  /** Reject stale edits before listing voices. The store checks the revision again under lock. */
  async save(
    ownerId: string,
    agentId: string,
    revision: string | null,
    voice: ReadbackVoice | null,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<void> {
    if (voice) {
      const saved = await this.store.getById({ ownerId }, agentId);
      if ((saved?.revision ?? null) !== revision)
        throw new ReadbackChangedError();
      const voiceName = await this.voiceName(ownerId, saved, voice, signal);
      if (signal.aborted) throw new SpeechUnavailableError();
      await this.store.set({ ownerId }, agentId, revision, {
        ...voice,
        voiceName,
      });
    } else {
      await this.store.set({ ownerId }, agentId, revision, null);
      this.previews.delete(ownerId);
    }
    this.listening.voiceChanged(ownerId, agentId);
    this.parts.changed(ownerId, agentId);
  }

  /** First use and a change of billing connection require an exact, recent sample. */
  private async voiceName(
    ownerId: string,
    saved: StoredReadback | undefined,
    voice: VoiceSelection,
    signal: AbortSignal,
  ): Promise<string> {
    if (saved?.provider !== voice.provider) {
      const preview = this.previews.get(ownerId);
      if (
        !preview ||
        preview.expires <= Date.now() ||
        preview.provider !== voice.provider ||
        preview.voiceId !== voice.voiceId
      )
        throw new PreviewRequiredError();
      return preview.voiceName;
    }
    if (saved.voiceId === voice.voiceId) return saved.voiceName;
    const catalog = await this.voices(ownerId, saved.provider, signal);
    const selected = catalog.find((item) => item.id === voice.voiceId);
    if (!selected) throw new VoiceUnavailableError();
    return selected.name;
  }

  /** Browsing and replacing a voice share the same limit and cancellation path. */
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
      const playback = this.listening.playback(ownerId, request);
      const lifetime = playback
        ? AbortSignal.any([signal, playback.signal])
        : signal;
      const previous = this.parts.take(ownerId, request, playback?.signal);
      const { agentId, text } = await this.reply(ownerId, request);
      const setting = await this.store.getById({ ownerId }, agentId);
      if (!setting || setting.revision !== request.revision)
        throw new ReadbackChangedError();
      const fingerprint = createHash("sha256").update(text).digest("base64url");
      if (
        previous &&
        (previous.agentId !== agentId || previous.fingerprint !== fingerprint)
      )
        throw new ReadbackMissingError();

      // A reset, changed roster or replaced voice can race both model and speech discovery.
      const verify = async () => {
        if (lifetime.aborted) throw new ReadbackChangedError();
        const current = await this.reply(ownerId, request);
        if (current.agentId !== agentId || current.text !== text)
          throw new ReadbackMissingError();
        if (playback) await playback.verify(agentId);
        else if (
          (await this.store.getById({ ownerId }, agentId))?.revision !==
          request.revision
        )
          throw new ReadbackChangedError();
        if (lifetime.aborted) throw new ReadbackChangedError();
      };

      const plan = prepareSpeech(text);
      let directActions = previous?.directActions ?? false;
      let rewrite = previous?.rewrite;
      const startRewrite =
        !previous && setting.rewriteActions === true && plan.actions.length > 0;
      if (
        (startRewrite && !playback) ||
        ((directActions || rewrite) && setting.rewriteActions !== true)
      )
        throw new ReadbackChangedError();
      if (playback) await playback.verify(agentId);
      if (lifetime.aborted) throw new ReadbackChangedError();
      this.reserve([ownerId, request.messageId.toLowerCase(), request.part]);
      if (startRewrite && playback) {
        playback.claim();
        const actions = planActions(plan.actions);
        directActions = actions?.direct.some(Boolean) ?? false;
        if (actions?.pending.length)
          rewrite = await this.rewriter.rewrite(
            ownerId,
            agentId,
            actions.pending,
            lifetime,
            verify,
          );
      }

      const beforeSpeech = async () => {
        await rewrite?.verify(lifetime);
        await verify();
      };
      // An empty result keeps the direct phrases even when no model words were accepted.
      const results = rewrite?.actions ?? (directActions ? [] : undefined);
      if (startRewrite || results) await beforeSpeech();
      let parts: string[];
      try {
        parts = speechParts(plan, results);
      } catch (error) {
        // Inserting words can activate a stack of otherwise empty styles too large for one part.
        if (previous || !results || !(error instanceof ReadbackTextError))
          throw error;
        directActions = false;
        rewrite = undefined;
        parts = speechParts(plan);
      }
      if (!parts.length) return null;
      const part = parts[request.part];
      if (!part) throw new ReadbackTextError();
      const { audio } = await this.speech.speak(
        ownerId,
        setting,
        part,
        lifetime,
        beforeSpeech,
      );
      if (playback) await beforeSpeech();
      if (lifetime.aborted) throw new ReadbackChangedError();
      if (request.part + 1 < parts.length)
        this.parts.keep(
          ownerId,
          request,
          { agentId, fingerprint, directActions, rewrite },
          playback?.signal,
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
