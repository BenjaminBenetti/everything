import type { ChannelActivity } from "@everything/conversation-contracts/channel";
import type { AgentDefinition } from "../../agent/model/agent.js";
import type { ChannelRepository } from "../interface/channel-repository.js";
import type { ChannelMessageStore } from "../interface/channel-message-repository.js";
import type { ChannelSessions } from "../interface/channel-sessions.js";
import type { ChannelDefinition, MemberScope } from "../model/channel.js";

/** Keep inference bounded for a large roster. Every batch sees the same pass boundary. */
const concurrentTurns = 4;

/** One user post owns one budget and one cancellation signal, independent of the number of tools. */
export class ChannelRun {
  // ===========================================
  // State and construction
  // ===========================================

  private readonly cancellation = new AbortController();
  private readonly failed = new Set<string>();
  private readonly working = new Set<string>();
  private readonly speakers = new Set<string>();
  private status: ChannelActivity["status"] = "running";
  private round = 0;
  readonly done: Promise<void>;

  /** Wait for the preceding run to release its Pi files before opening any replacement. */
  constructor(
    readonly channel: ChannelDefinition,
    private through: string,
    private readonly roster: Pick<ChannelRepository, "participants">,
    private readonly messages: Pick<ChannelMessageStore, "deliver" | "history">,
    private readonly sessions: Pick<ChannelSessions, "respond">,
    private readonly publish: (write: () => Promise<void>) => Promise<void>,
    previous?: Promise<void>,
  ) {
    this.done = this.run(previous);
  }

  /** Snapshot public activity without leaking model output or failure detail. */
  get activity(): ChannelActivity {
    return {
      status: this.status,
      round: this.round,
      workingIds: [...this.working],
      failedIds: [...this.failed],
    };
  }

  /** Revoke tools immediately, even if a transport is slow to acknowledge its abort. */
  stop(): void {
    if (this.status !== "running") return;
    this.status = "stopped";
    this.working.clear();
    this.cancellation.abort();
  }

  // ===========================================
  // Round scheduling
  // ===========================================

  /** Round zero wakes everyone. Later rounds wake each recipient of one or more other posts once. */
  private async run(previous?: Promise<void>): Promise<void> {
    const { ownerId, id: channelId, memberIds, followUpLimit } = this.channel;
    const { signal } = this.cancellation;
    try {
      await previous;
      while (!signal.aborted) {
        const agents = await this.roster.participants({ ownerId, channelId });
        if (signal.aborted) return;
        const eligible = agents.filter(
          (agent) =>
            !this.failed.has(agent.id) &&
            (this.round === 0 || this.heardFromOthers(agent.id)),
        );
        if (!eligible.length) break;
        const boundary = this.through;
        this.speakers.clear();
        const members = agents.map(({ id, name }) => ({ id, name }));
        for (
          let start = 0;
          start < eligible.length && !signal.aborted;
          start += concurrentTurns
        ) {
          await Promise.all(
            eligible
              .slice(start, start + concurrentTurns)
              .map((agent) => this.respond(agent, members, boundary)),
          );
        }
        if (
          signal.aborted ||
          !this.speakers.size ||
          !agents.some(
            (agent) =>
              !this.failed.has(agent.id) && this.heardFromOthers(agent.id),
          )
        )
          break;
        if (this.round === followUpLimit) {
          this.status = "limit";
          return;
        }
        this.round++;
      }
    } catch {
      // A roster read failure ends the whole pass. A single model failure is isolated below.
      if (!signal.aborted) for (const id of memberIds) this.failed.add(id);
    } finally {
      if (this.status === "running") this.status = "idle";
    }
  }

  /** A speaker never wakes itself, no matter how many times it posted. */
  private heardFromOthers(agentId: string): boolean {
    return (
      this.speakers.size > 1 ||
      (this.speakers.size === 1 && !this.speakers.has(agentId))
    );
  }

  /** Bind history, delivery and cancellation to this member for this turn only. */
  private async respond(
    agent: AgentDefinition,
    members: readonly Pick<AgentDefinition, "id" | "name">[],
    through: string,
  ): Promise<void> {
    const { signal } = this.cancellation;
    const { ownerId, id: channelId, name } = this.channel;
    const scope: MemberScope = { ownerId, channelId, agentId: agent.id };
    let open = true;
    const requireOpen = () => {
      signal.throwIfAborted();
      if (!open) throw new Error("Channel turn finished");
    };
    this.working.add(agent.id);
    try {
      await this.sessions.respond(
        agent,
        {
          channelId,
          name,
          members,
          through,
          remainingFollowUps: this.channel.followUpLimit - this.round,
          history: async (before, after) => {
            requireOpen();
            const page = await this.messages.history(scope, {
              through,
              ...(before ? { before } : {}),
              ...(after ? { after } : {}),
            });
            requireOpen();
            return page;
          },
          sendMessage: (text) =>
            this.publish(async () => {
              // The same lock admits edits, fresh posts, stop and removal. Check inside it.
              requireOpen();
              const saved = await this.messages.deliver(scope, text);
              this.through = saved.id;
              this.speakers.add(agent.id);
            }),
        },
        signal,
      );
    } catch {
      if (!signal.aborted) this.failed.add(agent.id);
    } finally {
      open = false;
      this.working.delete(agent.id);
    }
  }
}
