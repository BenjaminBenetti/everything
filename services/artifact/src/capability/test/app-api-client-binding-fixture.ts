import { randomUUID } from "node:crypto";
import { everythingAppClientId } from "@everything/artifact-contracts/everything-api";
import type { WithinArtifactScope } from "../../artifact/interface/artifact-repository.js";
import type { AppApiClientBindingRepository } from "../interface/app-api-client-binding-repository.js";
import type {
  AppApiClientBinding,
  AppApiClientState,
} from "../model/app-api-client-binding.js";
import { AppApiNotReadyError } from "../error/app-api-client-errors.js";
import type { AppApiReadiness } from "../error/app-api-client-errors.js";

/** Whether a binding belongs to the scope's app. */
function within(
  scope: WithinArtifactScope,
  binding: AppApiClientBinding,
): boolean {
  return (
    binding.ownerId === scope.ownerId && binding.artifactId === scope.artifactId
  );
}

/**
 * In-memory bindings with the PostgreSQL repository's scoping, uniqueness, and conditional writes:
 * one binding per app, every generation change conditional on its number and state, deletion
 * records created for apps without a binding, and only revoked generations discarded.
 */
export class MemoryAppApiClientBindings implements AppApiClientBindingRepository {
  bindings: AppApiClientBinding[] = [];
  /** Operation names, in order, for checking what happened when. */
  readonly log: string[] = [];

  async getById(scope: WithinArtifactScope, id: string) {
    return this.bindings.find(
      (binding) => binding.id === id && within(scope, binding),
    );
  }
  async list(scope: WithinArtifactScope) {
    return this.bindings.filter((binding) => within(scope, binding));
  }
  async delete(scope: WithinArtifactScope, id: string) {
    this.bindings = this.bindings.filter(
      (binding) => !(binding.id === id && within(scope, binding)),
    );
  }
  async find(scope: WithinArtifactScope) {
    return this.bindings.find((binding) => within(scope, binding));
  }
  async reserve(scope: WithinArtifactScope, keycloakId: string) {
    this.log.push("reserve");
    if (
      this.bindings.some(
        (binding) =>
          binding.artifactId === scope.artifactId ||
          binding.keycloakId === keycloakId,
      )
    )
      throw new Error("duplicate key value violates unique constraint");
    const binding: AppApiClientBinding = {
      ...scope,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      clientId: everythingAppClientId(scope.artifactId),
      keycloakId,
      subject: null,
      generation: 1,
      state: "pending",
    };
    this.bindings.push(binding);
    return binding;
  }
  async renew(
    scope: WithinArtifactScope,
    generation: number,
    keycloakId: string,
  ) {
    this.log.push("renew");
    return this.change(scope, generation, ["revoked"], {
      generation: generation + 1,
      keycloakId,
      subject: null,
      state: "pending",
    });
  }
  async pin(scope: WithinArtifactScope, generation: number, subject: string) {
    this.log.push("pin");
    const binding = await this.find(scope);
    if (
      binding?.generation !== generation ||
      binding.state !== "pending" ||
      (binding.subject !== null && binding.subject !== subject)
    )
      return false;
    await this.change(scope, generation, ["pending"], { subject });
    return true;
  }
  async activate(scope: WithinArtifactScope, generation: number) {
    this.log.push("activate");
    const binding = await this.find(scope);
    if (binding?.subject === null) return false;
    return !!(await this.change(scope, generation, ["pending"], {
      state: "active",
    }));
  }
  async revoke(scope: WithinArtifactScope) {
    this.log.push("revoke");
    const binding = await this.find(scope);
    if (binding)
      await this.change(scope, binding.generation, ["pending", "active"], {
        state: "revoked",
      });
  }
  async markDeleting(scope: WithinArtifactScope) {
    this.log.push("markDeleting");
    const binding = await this.find(scope);
    if (binding) {
      await this.change(
        scope,
        binding.generation,
        ["pending", "active", "revoked", "deleting"],
        { state: "deleting" },
      );
      return;
    }
    this.bindings.push({
      ...scope,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      clientId: everythingAppClientId(scope.artifactId),
      keycloakId: null,
      subject: null,
      generation: 1,
      state: "deleting",
    });
  }
  async discard(scope: WithinArtifactScope, generation: number) {
    this.log.push("discard");
    this.bindings = this.bindings.filter(
      (binding) =>
        !(
          within(scope, binding) &&
          binding.generation === generation &&
          binding.state === "revoked"
        ),
    );
  }
  /** What the app's own record's deletion does: its binding goes with it. */
  cascade(artifactId: string) {
    this.bindings = this.bindings.filter(
      (binding) => binding.artifactId !== artifactId,
    );
  }

  /** Apply a change only to the scope's binding in this generation and one of these states. */
  private async change(
    scope: WithinArtifactScope,
    generation: number,
    states: readonly AppApiClientState[],
    changes: Partial<AppApiClientBinding>,
  ): Promise<AppApiClientBinding | undefined> {
    const index = this.bindings.findIndex(
      (binding) =>
        within(scope, binding) &&
        binding.generation === generation &&
        states.includes(binding.state),
    );
    if (index < 0) return undefined;
    const changed = { ...this.bindings[index]!, ...changes };
    this.bindings[index] = changed;
    return changed;
  }
}

/**
 * The activation gate, in memory: whether the installation has adopted scoped clients, and what a new
 * client is waiting for, if anything. Adoption happens on the first allowed issuance.
 */
export class FakeActivation {
  adopted = false;
  /** What issuance waits for; undefined allows it. */
  waiting: AppApiReadiness | undefined;
  issuances = 0;
  readonly log: string[];

  constructor(log: string[]) {
    this.log = log;
  }

  async activated() {
    return this.adopted;
  }

  async requireIssuance() {
    this.log.push("requireIssuance");
    this.issuances++;
    if (this.waiting) throw new AppApiNotReadyError(this.waiting);
    this.adopted = true;
  }
}

/** A fence that runs every change at once and records it, for tests without a database. */
export class RecordingFence {
  runs = 0;
  /** When set, every change is refused, as while a revert holds the fence. */
  held = false;
  async run<T>(change: () => Promise<T>): Promise<T> {
    if (this.held) throw new AppApiNotReadyError("revert");
    this.runs++;
    return change();
  }
}
