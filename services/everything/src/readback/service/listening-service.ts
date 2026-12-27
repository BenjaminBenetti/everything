import { randomUUID } from "node:crypto";
import {
  listeningHeartbeatMs,
  type ListeningTarget,
  type ReadbackMessage,
} from "@everything/conversation-contracts/readback";
import type { ChannelRepository } from "../../channel/interface/channel-repository.js";
import {
  ReadbackChangedError,
  ReadbackLimitError,
} from "../error/readback-errors.js";
import type {
  ListeningOperations,
  ListeningPlayback,
  ListeningReader,
} from "../interface/listening.js";
import type { ReadbackStore } from "../interface/readback-repository.js";

const lifetimeMs = 3 * listeningHeartbeatMs;
const turnCheckMs = 1_000;

/** No chat text, connection details, browser session or model selection is held here. */
interface Reservation {
  readonly id: string;
  readonly speakers: ReadonlyMap<string, string>;
  readonly lifetime: AbortController;
  readonly claimed: Set<string>;
  readonly channel?: { readonly id: string; readonly revision: string };
  active: boolean;
  expires: number;
  timer?: NodeJS.Timeout;
}

/** Keep at most one active chat per owner in the singleton runtime. Reservations expire even when idle. */
export class ListeningService implements ListeningOperations, ListeningReader {
  private readonly owners = new Map<string, Map<string, Reservation>>();

  constructor(
    private readonly voices: Pick<ReadbackStore, "getById" | "list">,
    private readonly channels: Pick<ChannelRepository, "getById">,
  ) {}

  // ===========================================
  // Browser lifecycle
  // ===========================================

  /** A late POST alone cannot turn listening on. Only its still-interested caller can activate the ID. */
  async reserve(ownerId: string, target: ListeningTarget): Promise<string> {
    const channel = "channelId" in target;
    const voices = channel ? target.voices : [target];
    const speakers = new Map(
      voices.map(({ agentId, revision }) => [agentId.toLowerCase(), revision]),
    );
    if (!speakers.size || speakers.size !== voices.length)
      throw new ReadbackChangedError();
    const entry: Reservation = {
      id: randomUUID(),
      speakers,
      lifetime: new AbortController(),
      claimed: new Set(),
      ...(channel
        ? {
            channel: {
              id: target.channelId.toLowerCase(),
              revision: target.revision,
            },
          }
        : {}),
      active: false,
      expires: 0,
    };
    const held = this.owners.get(ownerId) ?? new Map<string, Reservation>();
    this.owners.set(ownerId, held);
    held.set(entry.id, entry);
    this.extend(ownerId, entry);
    await this.verify(ownerId, entry);
    return entry.id;
  }

  /** An activation supersedes only earlier reservations. A heartbeat can never recreate a deleted ID. */
  async renew(ownerId: string, id: string): Promise<void> {
    const held = this.owners.get(ownerId);
    const entry = held?.get(id);
    if (!held || !entry) throw new ReadbackChangedError();
    await this.verify(ownerId, entry);
    if (this.owners.get(ownerId)?.get(id) !== entry)
      throw new ReadbackChangedError();
    for (const previous of held.values()) {
      if (previous === entry) break;
      this.revoke(ownerId, previous.id);
    }
    entry.active = true;
    this.extend(ownerId, entry);
  }

  /** A delayed stop from the previous tab cannot stop a newer listener. */
  revoke(ownerId: string, id: string): void {
    const held = this.owners.get(ownerId);
    if (!held) return;
    const entry = held.get(id);
    clearTimeout(entry?.timer);
    held.delete(id);
    if (!held.size) this.owners.delete(ownerId);
    entry?.lifetime.abort();
  }

  /** Stop both direct and channel work pinned to a replaced or removed voice. */
  voiceChanged(ownerId: string, agentId: string): void {
    for (const entry of this.owners.get(ownerId)?.values() ?? [])
      if (entry.speakers.has(agentId.toLowerCase()))
        this.revoke(ownerId, entry.id);
  }

  /** Reset invalidates pending activations as well as listening on the old direct history. */
  reset(ownerId: string, agentId: string): void {
    for (const entry of this.owners.get(ownerId)?.values() ?? [])
      if (!entry.channel && entry.speakers.has(agentId.toLowerCase()))
        this.revoke(ownerId, entry.id);
  }

  /** Storage replacement invalidates all pinned revisions, including lookups in flight. */
  clear(): void {
    for (const [ownerId, held] of this.owners)
      for (const id of held.keys()) this.revoke(ownerId, id);
  }

  // ===========================================
  // Playback admission
  // ===========================================

  /** Capture the exact activation. A later renewal can extend it, a new activation cannot replace it. */
  playback(
    ownerId: string,
    request: ReadbackMessage,
  ): ListeningPlayback | undefined {
    const channelId =
      "channelId" in request ? request.channelId.toLowerCase() : undefined;
    for (const entry of this.owners.get(ownerId)?.values() ?? []) {
      if (!entry.active || entry.channel?.id !== channelId) continue;
      if (
        "agentId" in request &&
        !entry.speakers.has(request.agentId.toLowerCase())
      )
        continue;
      return {
        signal: entry.lifetime.signal,
        verify: async (agentId) => {
          if (entry.speakers.get(agentId.toLowerCase()) !== request.revision)
            throw new ReadbackChangedError();
          await this.verify(ownerId, entry);
        },
        claim() {
          const id = request.messageId.toLowerCase();
          // Stop at the bound. Evicting an earlier ID would allow a duplicate paid request.
          if (entry.claimed.has(id) || entry.claimed.size >= 1_024)
            throw new ReadbackLimitError();
          entry.claimed.add(id);
        },
      };
    }
    return;
  }

  // ===========================================
  // Turn admission
  // ===========================================

  /** Recheck the exact speaker and scope at prompt time. A failed read must never fail a written turn. */
  async active(
    ownerId: string,
    agentId: string,
    channelId?: string,
  ): Promise<boolean> {
    for (const entry of this.owners.get(ownerId)?.values() ?? []) {
      if (
        !entry.active ||
        entry.channel?.id !== channelId ||
        !entry.speakers.has(agentId)
      )
        continue;
      let timer: NodeJS.Timeout | undefined;
      try {
        // A stalled voice lookup must not hold the entire teammate turn open.
        await Promise.race([
          this.verify(ownerId, entry),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              this.revoke(ownerId, entry.id);
              resolve();
            }, turnCheckMs);
          }),
        ]);
        return this.owners.get(ownerId)?.get(entry.id) === entry;
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
      }
    }
    return false;
  }

  private extend(ownerId: string, entry: Reservation): void {
    clearTimeout(entry.timer);
    entry.expires = Date.now() + lifetimeMs;
    entry.timer = setTimeout(
      () => this.revoke(ownerId, entry.id),
      lifetimeMs,
    ).unref();
  }

  /** A mute, expiry, reset or maintenance drain may win while the owner-scoped reads are pending. */
  private async verify(ownerId: string, entry: Reservation): Promise<void> {
    try {
      if (
        entry.expires <= Date.now() ||
        !(await this.matches(ownerId, entry)) ||
        entry.expires <= Date.now() ||
        this.owners.get(ownerId)?.get(entry.id) !== entry
      )
        throw new ReadbackChangedError();
    } catch (error) {
      this.revoke(ownerId, entry.id);
      throw error;
    }
  }

  /** Match all and only the configured current members. No caller-selected roster or member limit. */
  private async matches(
    ownerId: string,
    { speakers, channel }: Reservation,
  ): Promise<boolean> {
    if (!channel) {
      const [id, revision] = speakers.entries().next().value!;
      return (
        (await this.voices.getById({ ownerId }, id))?.revision === revision
      );
    }
    const [current, settings] = await Promise.all([
      this.channels.getById({ ownerId }, channel.id),
      this.voices.list({ ownerId }),
    ]);
    if (!current || current.revision !== channel.revision) return false;
    const members = new Set(current.memberIds);
    const configured = settings.filter(({ id }) => members.has(id));
    return (
      configured.length === speakers.size &&
      configured.every(({ id, revision }) => speakers.get(id) === revision)
    );
  }
}
