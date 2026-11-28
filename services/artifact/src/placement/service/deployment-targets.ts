import { DeploymentTargetError } from "../error/placement-errors.js";

/** Selection names only an installer-provisioned target. Connection details never cross Settings. */
export interface TargetSelection {
  read(): Promise<string>;
  save(id: string): Promise<void>;
}

/** A recorded target identifies one namespace installation across credential rotations. */
export interface TargetDescriptor {
  readonly id: string;
  readonly label: string;
  verify(): Promise<void>;
}

/** Resolve current policy separately from an existing resource's durable placement. */
export class DeploymentTargets<T extends TargetDescriptor> {
  constructor(
    private readonly selection: TargetSelection,
    private readonly local: T,
    private readonly remote: T | undefined,
  ) {}

  /** Resolve retained resources even after the owner resets future placement. */
  recorded(id = "local"): T {
    if (id === "local") return this.local;
    if (this.remote?.id === id) return this.remote;
    throw new DeploymentTargetError(
      "Restore the recorded app cluster profile to reach this release.",
    );
  }

  async selected(): Promise<T> {
    const target = this.recorded(await this.selection.read());
    await target.verify();
    return target;
  }

  async status() {
    return {
      selected: await this.selection.read(),
      remote: this.remote
        ? { id: this.remote.id, label: this.remote.label }
        : null,
    };
  }

  /** Test is read-only. Activation repeats validation before committing the selection. */
  async configure(id: string, activate: boolean) {
    const target = this.recorded(id);
    await target.verify();
    if (activate) await this.selection.save(target.id);
    return this.status();
  }
}
