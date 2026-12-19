import AsyncLock from "async-lock";

/** Adapt the established keyed lock to the main-agent lifecycle. */
export class AgentLock {
  // ===========================================
  // State
  // ===========================================

  private readonly lock = new AsyncLock();

  // ===========================================
  // Operations
  // ===========================================

  /** Serialize one agent's work while allowing unrelated agents to proceed concurrently. */
  run<T>(agentId: string, operation: () => Promise<T>): Promise<T> {
    // PostgreSQL UUIDs are case insensitive. Spelling the same ID differently must share the lock.
    return this.lock.acquire(agentId.toLowerCase(), operation);
  }
}
