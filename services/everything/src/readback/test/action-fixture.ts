import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { InferenceSelection } from "@everything/provider-contracts/inference";
import type { ReadbackMessage } from "@everything/conversation-contracts/readback";
import type { InferenceRuntime } from "../../runtime/interface/inference-runtime.js";
import { ModelActionRewriter } from "../adapter/model-action-rewriter.js";
import { ReadbackChangedError } from "../error/readback-errors.js";
import type { ReadbackStore } from "../interface/readback-repository.js";
import type { StoredReadback } from "../model/readback.js";
import { ListeningService } from "../service/listening-service.js";
import { ReadbackService } from "../service/readback-service.js";

type Completion = InferenceRuntime["models"]["completeSimple"];

/** Record the standalone boundary without starting a provider, session or speech transport. */
export function syntheticModel() {
  const state = {
    selections: [] as { ownerId: string; selection: InferenceSelection }[],
    calls: [] as Parameters<Completion>[],
    dispatched: 0,
    modelId: undefined as string | undefined,
    maxTokens: 96,
    answer: {
      stopReason: "stop",
      content: [{ type: "text", text: '{"actions":["I wave."]}' }],
    } as Partial<AssistantMessage>,
    select: async () => {},
    payload: async () => {},
    finish: async (_signal: AbortSignal) => {},
  };
  const completeSimple: Completion = async (...args) => {
    state.calls.push(args);
    const [model, , options] = args;
    await state.payload();
    await options?.onPayload?.({}, model);
    state.dispatched++;
    await state.finish(options!.signal!);
    return state.answer as AssistantMessage;
  };
  return {
    state,
    async create(
      ownerId: string,
      selection: InferenceSelection,
    ): Promise<InferenceRuntime> {
      state.selections.push({ ownerId, selection });
      await state.select();
      return {
        model: {
          id: state.modelId ?? selection.model,
          maxTokens: state.maxTokens,
          contextWindow: 8192,
        } as InferenceRuntime["model"],
        models: { completeSimple } as InferenceRuntime["models"],
        compactionExtension: () => {
          throw new Error("Unexpected session");
        },
      };
    },
  };
}

/** Two different inference selections and independently billed voices under one synthetic owner. */
export function actionFixture(t: TestContext, timeoutMs?: number) {
  const ownerId = "test-owner";
  const direct = "first";
  const sender = "second";
  const createdAt = "2026-01-01T00:00:00Z";
  const channel = {
    ownerId,
    id: "room",
    revision: "room-revision",
    createdAt,
    memberIds: [direct, sender],
    name: "Private channel name",
    followUpLimit: 1,
  };
  const voices = new Map<string, StoredReadback>(
    [direct, sender].map((id) => [
      id,
      {
        id,
        ownerId,
        createdAt,
        revision: id + "-revision",
        voiceId: id + "-v",
        voiceName: "Private voice name",
        provider: id === direct ? "grok" : "xai",
        rewriteActions: true,
      },
    ]),
  );
  const store: ReadbackStore = {
    async list(scope) {
      return scope.ownerId === ownerId ? [...voices.values()] : [];
    },
    async getById(scope, id) {
      if (scope.ownerId === ownerId) return voices.get(id);
    },
    async set(scope, id, revision, next) {
      if (
        scope.ownerId !== ownerId ||
        (voices.get(id)?.revision ?? null) !== revision
      )
        throw new ReadbackChangedError();
      if (next)
        voices.set(id, {
          ...next,
          id,
          ownerId,
          createdAt,
          revision: randomUUID(),
        });
      else voices.delete(id);
    },
  };
  const listening = new ListeningService(store, {
    async getById(scope, id) {
      if (scope.ownerId === ownerId && channel.id === id) return channel;
    },
  });
  t.after(() => listening.clear());

  const saved = new Map<string, InferenceSelection>([
    [
      direct,
      {
        provider: "anthropic",
        model: "saved-one",
        effort: "high",
        speed: "fast",
        contextLimit: 75000,
      },
    ],
    [
      sender,
      {
        provider: "openai-compatible",
        model: "owner-custom-id",
        effort: "off",
        speed: "ultrafast",
      },
    ],
  ]);
  const model = syntheticModel();
  const lookups: { ownerId: string; agentId: string }[] = [];
  const spoken: {
    ownerId: string;
    provider: string;
    voiceId: string;
    text: string | undefined;
  }[] = [];
  const log = {
    text: "*waves* Hello.",
    author: "assistant" as "assistant" | "user",
    sender: sender as string | null,
    missing: false,
    lookup: async () => {},
    catalog: async () => {},
    speech: async () => {},
  };
  const service = new ReadbackService(
    store,
    {
      async getById(scope, id) {
        if (
          log.missing ||
          scope.ownerId !== ownerId ||
          scope.agentId !== direct
        )
          return;
        return {
          id,
          createdAt,
          role: log.author,
          text: log.text,
          attachments: [],
        };
      },
    },
    {
      async getById(scope, id) {
        if (
          log.missing ||
          scope.ownerId !== ownerId ||
          scope.channelId !== channel.id
        )
          return;
        return {
          id,
          createdAt,
          text: log.text,
          sender: log.sender
            ? { id: log.sender, name: "Private sender", avatarId: "avatar-01" }
            : null,
        };
      },
    },
    {
      async drain() {},
      async voices() {
        return [];
      },
      async speak(ownerId, { provider, voiceId }, text, signal, beforeSend) {
        await log.catalog();
        await beforeSend?.();
        signal.throwIfAborted();
        spoken.push({ ownerId, provider, voiceId, text });
        await log.speech();
        return { audio: Buffer.alloc(0), voiceName: "Sample" };
      },
    },
    listening,
    new ModelActionRewriter(
      {
        async getById(scope, agentId) {
          lookups.push({ ...scope, agentId });
          await log.lookup();
          if (scope.ownerId !== ownerId) return;
          return {
            inference: saved.get(agentId) ?? null,
            systemPrompt: "Private prompt",
          };
        },
      },
      model,
      timeoutMs,
    ),
  );
  const dm = { agentId: direct, revision: voices.get(direct)!.revision };
  const room = {
    channelId: channel.id,
    revision: channel.revision,
    voices: [...voices.values()].map(({ id, revision }) => ({
      agentId: id,
      revision,
    })),
  };
  const request = { ...dm, messageId: "reply", part: 0 };
  const post = {
    channelId: channel.id,
    revision: voices.get(sender)!.revision,
    messageId: "post",
    part: 0,
  };
  async function listen(target: typeof dm | typeof room = dm) {
    const id = await listening.reserve(ownerId, target);
    await listening.renew(ownerId, id);
    return id;
  }
  function play(
    item: ReadbackMessage = request,
    signal = new AbortController().signal,
  ) {
    return service.message(ownerId, item, signal);
  }
  return {
    ownerId,
    direct,
    sender,
    voices,
    saved,
    log,
    channel,
    service,
    listening,
    model: model.state,
    lookups,
    spoken,
    dm,
    room,
    request,
    post,
    listen,
    play,
  };
}
