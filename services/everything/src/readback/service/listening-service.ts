import { randomUUID } from "node:crypto";
import {
  listeningHeartbeatMs,
  type ListeningTarget,
} from "@everything/conversation-contracts/readback";
import type { ChannelRepository } from "../../channel/interface/channel-repository.js";
import { ReadbackChangedError } from "../error/readback-errors.js";
import type {
  ListeningOperations,
  ListeningReader,
} from "../interface/listening.js";
import type { ReadbackStore } from "../interface/readback-repository.js";

const lifetimeMs = 3 * listeningHeartbeatMs;
const turnCheckMs = 1_000;

/** No chat text, connection details, browser session or model selection is held here. */
interface Reservation {
  readonly id: string;
  readonly speakers: ReadonlyMap<string, string>;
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
    clearTimeout(held.get(id)?.timer);
    held.delete(id);
    if (!held.size) this.owners.delete(ownerId);
  }

  /** Reset invalidates pending activations as well as listening on the old direct history. */
  reset(ownerId: string, agentId: string): void {
    for (const entry of this.owners.get(ownerId)?.values() ?? [])
      if (!entry.channel && entry.speakers.has(agentId))
        this.revoke(ownerId, entry.id);
  }

  /** Storage replacement invalidates all pinned revisions, including lookups in flight. */
  clear(): void {
    for (const held of this.owners.values())
      for (const entry of held.values()) clearTimeout(entry.timer);
    this.owners.clear();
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
