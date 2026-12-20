import AsyncLock from "async-lock";
import type {
  Channel,
  ChannelActivity,
  ChannelSettings,
  ChannelSnapshot,
} from "@everything/conversation-contracts/channel";
import { AgentNotFoundError } from "../../agent/error/agent-errors.js";
import { ServiceShuttingDownError } from "../../conversation/error/conversation-errors.js";
import {
  ChannelChangedError,
  ChannelNotFoundError,
} from "../error/channel-errors.js";
import type { ChannelMessageStore } from "../interface/channel-message-repository.js";
import type { ChannelOperations } from "../interface/channel-operations.js";
import type { ChannelRepository } from "../interface/channel-repository.js";
import type {
  ChannelRetirement,
  ChannelSessions,
} from "../interface/channel-sessions.js";
import type { ChannelDefinition, ChannelScope } from "../model/channel.js";
import { ChannelRun } from "./channel-run.js";

const idle: ChannelActivity = {
  status: "idle",
  round: 0,
  workingIds: [],
  failedIds: [],
};

/** Never publish ownership metadata from an internal directory record. */
function represent({
  ownerId: _ownerId,
  ...channel
}: ChannelDefinition): Channel {
  return channel;
}

/** Coordinate the channel directory, ordered posts and interruptible collaboration in one runtime. */
export class ChannelService implements ChannelOperations, ChannelRetirement {
  // ===========================================
  // State and construction
  // ===========================================

  private readonly locks = new AsyncLock();
  private readonly active = new Map<string, ChannelRun>();
  private readonly draining = new Set<ChannelRun>();
  private readonly outcomes = new Map<string, ChannelActivity>();
  private readonly retiring = new Set<string>();
  private readonly writes = new Set<Promise<unknown>>();
  private closing = false;

  /** Inject scoped stores and an isolated runtime that cannot target a different conversation. */
  constructor(
    private readonly channels: ChannelRepository,
    private readonly messages: ChannelMessageStore,
    private readonly sessions: ChannelSessions,
  ) {}

  // ===========================================
  // Directory
  // ===========================================

  /** Return all channels owned by this identity. */
  async list(ownerId: string): Promise<Channel[]> {
    return (await this.channels.list({ ownerId })).map(represent);
  }

  /** Creating a channel never runs a model. */
  create(ownerId: string, settings: ChannelSettings): Promise<Channel> {
    return this.change(ownerId, async () => {
      this.requireAvailable(settings.memberIds);
      return represent(await this.channels.create({ ownerId }, settings));
    });
  }

  /** A successful edit stops the old roster and budget. New members join on the next user post. */
  update(
    scope: ChannelScope,
    revision: string,
    settings: ChannelSettings,
  ): Promise<Channel> {
    return this.change(scope.ownerId, async () => {
      this.requireAvailable(settings.memberIds);
      const channel = await this.channels.update(scope, revision, settings);
      this.active.get(channel.id)?.stop();
      this.outcomes.delete(channel.id);
      return represent(channel);
    });
  }

  /** Remove public state under the gate, then drain Pi outside it before unlinking private files. */
  async delete(scope: ChannelScope, revision: string): Promise<void> {
    const { ownerId } = scope;
    const { channelId, owners, done } = await this.change(ownerId, async () => {
      const channel = await this.requireChannel(scope);
      if (channel.revision !== revision) throw new ChannelChangedError();
      const owners = await this.channels.sessionOwners(scope);
      await this.channels.delete({ ownerId }, channel.id);
      const current = this.active.get(channel.id);
      current?.stop();
      this.active.delete(channel.id);
      this.outcomes.delete(channel.id);
      return { channelId: channel.id, owners, done: current?.done };
    });
    await done;
    for (const agentId of owners)
      await this.sessions.forget({ ownerId, channelId, agentId });
  }

  // ===========================================
  // Collaboration
  // ===========================================

  /** Read activity before the page, so a settled result includes the final committed posts. */
  async snapshot(
    scope: ChannelScope,
    before?: string,
  ): Promise<ChannelSnapshot> {
    const channel = await this.requireChannel(scope);
    const activity =
      this.active.get(channel.id)?.activity ??
      this.outcomes.get(channel.id) ??
      idle;
    return {
      channel: represent(channel),
      activity,
      ...(await this.messages.page(scope, before)),
    };
  }

  /** Commit the user post before superseding existing work, then return without awaiting inference. */
  send(scope: ChannelScope, text: string, revision?: string): Promise<string> {
    return this.change(scope.ownerId, async () => {
      const channel = await this.requireChannel(scope);
      if (revision !== undefined && revision !== channel.revision)
        throw new ChannelChangedError();
      this.requireAvailable(channel.memberIds);
      const post = await this.messages.post(scope, text);
      const previous = this.active.get(channel.id);
      previous?.stop();
      this.outcomes.delete(channel.id);
      if (this.closing) return post.id;
      const run = new ChannelRun(
        channel,
        post.id,
        this.channels,
        this.messages,
        this.sessions,
        (write) => this.change(scope.ownerId, write),
        previous?.done,
      );
      this.active.set(channel.id, run);
      this.draining.add(run);
      void run.done.then(() => {
        this.draining.delete(run);
        if (this.active.get(channel.id) !== run) return;
        this.active.delete(channel.id);
        const activity = run.activity;
        if (activity.status !== "idle" || activity.failedIds.length)
          this.outcomes.set(channel.id, activity);
      });
      return post.id;
    });
  }

  /** Stop is immediate from the user's perspective. A new turn waits for abort and disposal. */
  stop(scope: ChannelScope): Promise<void> {
    return this.change(scope.ownerId, async () => {
      const channel = await this.requireChannel(scope);
      this.active.get(channel.id)?.stop();
    });
  }

  // ===========================================
  // Lifecycle
  // ===========================================

  /** Stop every affected pass, including superseded turns still closing a file, before deletion. */
  async retire(
    ownerId: string,
    agentId: string,
    remove: () => Promise<void>,
  ): Promise<void> {
    const affected = await this.change(ownerId, async () => {
      this.retiring.add(agentId);
      const runs = [...this.draining].filter(
        (run) =>
          run.channel.ownerId === ownerId &&
          run.channel.memberIds.includes(agentId),
      );
      for (const run of runs) run.stop();
      return runs;
    });
    try {
      await Promise.all(affected.map((run) => run.done));
      await remove();
    } finally {
      this.retiring.delete(agentId);
    }
  }

  /** Reject new tool writes and turns, and wait for all admitted writes and sessions to finish. */
  async close(): Promise<void> {
    this.closing = true;
    await this.drain();
  }

  /** Maintenance may reopen admission after all previously admitted work has settled. */
  async drain(): Promise<void> {
    for (const run of this.draining) run.stop();
    await Promise.allSettled([
      ...this.writes,
      ...[...this.draining].map((run) => run.done),
    ]);
  }

  /** Serialize only short mutations per owner. Never hold this lock over inference or abort. */
  private async change<T>(ownerId: string, work: () => Promise<T>): Promise<T> {
    if (this.closing) throw new ServiceShuttingDownError();
    const write = this.locks.acquire("channels:" + ownerId, async () => {
      if (this.closing) throw new ServiceShuttingDownError();
      return work();
    });
    this.writes.add(write);
    try {
      return await write;
    } finally {
      this.writes.delete(write);
    }
  }

  /** The database returns canonical UUIDs for all in-memory lookups. */
  private async requireChannel({
    ownerId,
    channelId,
  }: ChannelScope): Promise<ChannelDefinition> {
    const channel = await this.channels.getById({ ownerId }, channelId);
    if (!channel) throw new ChannelNotFoundError();
    return channel;
  }

  /** No new workspace access while a member's runtime and files are being removed. */
  private requireAvailable(ids: readonly string[]): void {
    if (ids.some((id) => this.retiring.has(id.toLowerCase())))
      throw new AgentNotFoundError();
  }
}
