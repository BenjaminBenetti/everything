import type { AgentCatalog } from "../../agent/interface/agent-catalog.js";
import type { EffectiveModel } from "@everything/provider-contracts/inference";
import type { AgentRemoval } from "../../agent/interface/agent-removal.js";
import type { ChannelRetirement } from "../../channel/interface/channel-sessions.js";
import type { ListeningOperations } from "../../readback/interface/listening.js";
import type { AgentDefinition } from "../../agent/model/agent.js";
import type { AgentSessionFactory } from "../../runtime/interface/agent-session.js";
import {
  unloadedRuntimeStatus,
  type RuntimeStatus,
} from "../../runtime/model/runtime-status.js";
import { AgentRuntime } from "../../runtime/service/agent-runtime.js";
import { ReplyingAgentSession } from "../../runtime/service/replying-agent-session.js";
import type { AgentWorkspaces } from "../../workspace/interface/agent-workspaces.js";
import {
  ConversationBusyError,
  ConversationChangedError,
  EmptyMessageError,
  ServiceShuttingDownError,
} from "../error/conversation-errors.js";
import type { ConversationOperations } from "../interface/conversation-operations.js";
import type { MainThreadReset } from "../interface/main-thread-reset.js";
import type { ConversationMessageStore } from "../interface/message-repository.js";
import type { MessagePage, MessageReceipt } from "../model/message.js";
import type { SendMessageBody } from "../schema/message-request.js";
import { userMessagePrompt } from "../../runtime/prompt/user-message-prompt.js";
import { AgentLock } from "./agent-lock.js";
import type { SubagentScope } from "../../subagent/interface/subagent-operations.js";
import type {
  SubagentSession,
  SubagentSessionAccess,
} from "../../subagent/interface/subagent-sessions.js";
import type {
  MonitorActivity,
  MonitorLifecycle,
  MonitorOperations,
} from "../../monitor/interface/monitor-operations.js";

/** Coordinates durable chat and interruptible execution through runtime and storage interfaces. */
export class ConversationService
  implements ConversationOperations, AgentRemoval, SubagentSessionAccess
{
  // ===========================================
  // State
  // ===========================================

  private readonly runtimes = new Map<string, AgentRuntime>();
  private readonly runtimeDefinitions = new Map<string, string>();
  private readonly runtimeModels = new Map<string, EffectiveModel>();
  private readonly locks = new AgentLock();
  private closing = false;

  // ===========================================
  // Construction
  // ===========================================

  /** Inject ownership, chat storage, runtime and workspace lifecycles, monitors and durable reset support. */
  constructor(
    private readonly agents: Pick<AgentCatalog, "get" | "delete">,
    private readonly messages: ConversationMessageStore,
    private readonly sessions: AgentSessionFactory,
    private readonly workspaces: Pick<AgentWorkspaces, "remove">,
    private readonly monitors?: Pick<MonitorLifecycle, "stopAgent"> &
      Pick<MonitorOperations, "list"> &
      MonitorActivity,
    private readonly mainThread?: MainThreadReset,
    private readonly channels?: ChannelRetirement,
    private readonly listening?: Pick<ListeningOperations, "reset">,
  ) {}

  // ===========================================
  // Operations
  // ===========================================

  /** Read only an existing runtime's applied capabilities, after ownership and lifecycle checks. */
  appliedModel(
    ownerId: string,
    agentId: string,
  ): Promise<EffectiveModel | null> {
    return this.locks.run(agentId, async () => {
      await this.agents.get(ownerId, agentId);
      return this.runtimeModels.get(agentId) ?? null;
    });
  }

  /** Read a page of visible history only after verifying ownership. */
  async list(
    ownerId: string,
    agentId: string,
    before?: string,
  ): Promise<MessagePage> {
    await this.agents.get(ownerId, agentId);
    return this.messages.page({ ownerId, agentId }, before);
  }

  /**
   * Interrupt the main turn, retain background forks, and persist and start the new user input. The
   * message and its attachments are saved together; the turn receives their paths, not their contents.
   */
  async send(
    ownerId: string,
    agentId: string,
    { text = "", attachmentIds = [] }: SendMessageBody,
  ): Promise<MessageReceipt> {
    if (!text.trim() && !attachmentIds.length) throw new EmptyMessageError();
    return this.locks.run(agentId, async () => {
      if (this.closing) throw new ServiceShuttingDownError();
      const agent = await this.agents.get(ownerId, agentId);
      const runtime = await this.loadRuntime(agent);
      await runtime.stop("turn");
      const message = await this.messages.append(
        { ownerId, agentId },
        "user",
        text,
        attachmentIds,
      );
      return {
        messageId: message.id,
        runId: runtime.start(
          userMessagePrompt(message.text, message.attachments),
        ),
      };
    });
  }

  /** Return execution status and a monitor count without exposing private Pi messages, commands, or storage paths. */
  async status(ownerId: string, agentId: string): Promise<RuntimeStatus> {
    await this.agents.get(ownerId, agentId);
    return {
      ...(this.runtimes.get(agentId)?.status ?? unloadedRuntimeStatus),
      // Monitors outlive a runtime reload, so they are counted even before the runtime loads again.
      monitorCount: this.monitors?.runningCount({ ownerId, agentId }) ?? 0,
    };
  }

  /** Authorize and serialize private work with main-conversation lifecycle, without interrupting it. */
  withSubagents<T>(
    scope: SubagentScope,
    load: boolean,
    operation: (session: SubagentSession | undefined) => Promise<T>,
  ): Promise<T> {
    return this.locks.run(scope.agentId, async () => {
      if (this.closing) throw new ServiceShuttingDownError();
      const agent = await this.agents.get(scope.ownerId, scope.agentId);
      const runtime =
        this.runtimes.get(agent.id) ??
        (load ? await this.loadRuntime(agent) : undefined);
      return operation(runtime?.subagents);
    });
  }

  /** Stop active work, including monitors, while retaining the saved conversation. */
  async interrupt(ownerId: string, agentId: string): Promise<void> {
    await this.locks.run(agentId, async () => {
      await this.agents.get(ownerId, agentId);
      await this.stopWork(agentId, async () => {
        await this.runtimes.get(agentId)?.stop();
      });
    });
  }

  /** Reset only an idle teammate. The same lock admits sends, private messages and wakeups. */
  async reset(
    ownerId: string,
    agentId: string,
    lastMessageId: string | null,
  ): Promise<void> {
    await this.locks.run(agentId, async () => {
      if (this.closing) throw new ServiceShuttingDownError();
      const agent = await this.agents.get(ownerId, agentId);
      const scope = { ownerId, agentId: agent.id };
      const runtime = this.runtimes.get(agent.id);
      // list includes completed commands whose event is still waiting for delivery.
      const requireIdle = () => {
        if (runtime?.busy || this.monitors?.list(scope).length)
          throw new ConversationBusyError();
      };
      requireIdle();
      if (!this.mainThread) throw new Error("Main thread storage unavailable");
      await this.mainThread.reset(scope, lastMessageId, (sessionId) => {
        // An internal completion may have woken the main session while we waited for storage.
        requireIdle();
        if (runtime && sessionId && runtime.status.sessionId !== sessionId)
          throw new ConversationChangedError();
        return this.unloadRuntime(agent.id);
      });
      this.listening?.reset(ownerId, agent.id);
    });
  }

  /** Stop work, remove desired state, then clean up its pod and files; reconciliation retries interrupted cleanup. */
  async delete(ownerId: string, agentId: string): Promise<void> {
    await this.locks.run(agentId, async () => {
      const { id } = await this.agents.get(ownerId, agentId);
      const remove = () =>
        this.stopWork(id, async () => {
          await this.unloadRuntime(id);
          await this.agents.delete(ownerId, id);
          await this.workspaces.remove(id);
        });
      if (this.channels) await this.channels.retire(ownerId, id, remove);
      else await remove();
    });
  }

  /** Reject new work and flush active runtime operations before the process exits. */
  async close(): Promise<void> {
    this.closing = true;
    await Promise.all(
      [...this.runtimes.keys()].map((agentId) =>
        this.locks.run(agentId, () => this.unloadRuntime(agentId)),
      ),
    );
  }

  // ===========================================
  // Runtime lifecycle
  // ===========================================

  /** Apply profile changes on the next turn while reopening the same durable session and history. */
  private async loadRuntime(agent: AgentDefinition): Promise<AgentRuntime> {
    const loaded = this.runtimes.get(agent.id);
    const definition = JSON.stringify([
      agent.name,
      agent.systemPrompt,
      agent.inference,
    ]);
    if (loaded && this.runtimeDefinitions.get(agent.id) === definition)
      return loaded;
    if (loaded) await this.unloadRuntime(agent.id);
    await this.mainThread?.recover({
      ownerId: agent.ownerId,
      agentId: agent.id,
    });
    let delivered = 0;
    const session = await this.sessions.create(agent, async (text) => {
      // A delayed tool callback from a released session cannot repopulate a reset conversation.
      if (this.runtimes.get(agent.id) !== runtime || !runtime.busy)
        throw new Error("Session closed");
      await this.appendReply(agent, text);
      delivered++;
    });
    const runtime = new AgentRuntime(
      new ReplyingAgentSession(session, () => delivered),
      { ownerId: agent.ownerId, agentId: agent.id },
    );
    this.runtimes.set(agent.id, runtime);
    if (session.modelInfo) this.runtimeModels.set(agent.id, session.modelInfo);
    this.runtimeDefinitions.set(agent.id, definition);
    return runtime;
  }

  /** Run `work` while the teammate's monitors are stopped and new ones refused, so its tools cannot start survivors. */
  private async stopWork(
    agentId: string,
    work: () => Promise<void>,
  ): Promise<void> {
    if (this.monitors) await this.monitors.stopAgent(agentId, work);
    else await work();
  }

  /** Stop and release a loaded runtime; one already unloaded, for example by deletion, is ignored. */
  private async unloadRuntime(agentId: string): Promise<void> {
    const runtime = this.runtimes.get(agentId);
    if (!runtime) return;
    await runtime.close();
    this.runtimes.delete(agentId);
    this.runtimeDefinitions.delete(agentId);
    this.runtimeModels.delete(agentId);
  }

  /** Persist a message the agent deliberately sent to its owner, together with its unread update. */
  private async appendReply(
    agent: AgentDefinition,
    text: string,
  ): Promise<void> {
    await this.messages.deliver(
      { ownerId: agent.ownerId, agentId: agent.id },
      text,
    );
  }
}
