import { randomUUID } from "node:crypto";
import {
  In,
  IsNull,
  Not,
  type DataSource,
  type EntityManager,
  type FindOptionsWhere,
} from "typeorm";
import { everythingAppClientId } from "@everything/artifact-contracts/everything-api";
import { BaseRepository } from "@everything/persistence/repository";
import { serializableTransaction } from "@everything/persistence/transaction";
import type { WithinArtifactScope } from "../../artifact/interface/artifact-repository.js";
import type { AppApiClientBindingRepository } from "../interface/app-api-client-binding-repository.js";
import type { AppApiClientBinding } from "../model/app-api-client-binding.js";
import { AppApiClientBindingEntity } from "../schema/app-api-client-binding-entity.js";

/** Persist app API client bindings, scoped to their owner and app. */
export class PostgresAppApiClientBindingRepository
  extends BaseRepository<AppApiClientBinding, WithinArtifactScope>
  implements AppApiClientBindingRepository
{
  // ===========================================
  // Construction
  // ===========================================

  /** Bind the ORM repository, or a transaction's; an app has at most one binding. */
  constructor(database: Pick<DataSource, "getRepository">) {
    super(database.getRepository(AppApiClientBindingEntity), {});
  }

  // ===========================================
  // Operations
  // ===========================================

  /** Find the app's binding within scope. */
  async find(
    scope: WithinArtifactScope,
  ): Promise<AppApiClientBinding | undefined> {
    return (await this.orm.findOneBy(this.scopeWhere(scope))) ?? undefined;
  }

  /** Insert generation 1; the unique app and Keycloak ID refuse a second record. */
  async reserve(
    scope: WithinArtifactScope,
    keycloakId: string,
  ): Promise<AppApiClientBinding> {
    const where = this.scopeWhere(scope);
    const binding: AppApiClientBinding = {
      ...where,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      clientId: everythingAppClientId(where.artifactId),
      keycloakId,
      subject: null,
      generation: 1,
      state: "pending",
    };
    await this.orm.insert(binding);
    return binding;
  }

  /** Move a revoked generation to the next, pending under a new Keycloak ID. */
  async renew(
    scope: WithinArtifactScope,
    generation: number,
    keycloakId: string,
  ): Promise<AppApiClientBinding | undefined> {
    const { affected } = await this.orm.update(
      { ...this.scopeWhere(scope), generation, state: "revoked" },
      {
        generation: generation + 1,
        keycloakId,
        subject: null,
        state: "pending",
      },
    );
    return affected === 1 ? this.find(scope) : undefined;
  }

  /** Set the subject of a pending generation that has none, or confirm the one it has. */
  async pin(
    scope: WithinArtifactScope,
    generation: number,
    subject: string,
  ): Promise<boolean> {
    const where: FindOptionsWhere<AppApiClientBinding> = {
      ...this.scopeWhere(scope),
      generation,
      state: "pending",
    };
    const { affected } = await this.orm.update(
      { ...where, subject: IsNull() },
      { subject },
    );
    return affected === 1 || (await this.orm.existsBy({ ...where, subject }));
  }

  /** Activate a pending generation whose subject is pinned. */
  async activate(
    scope: WithinArtifactScope,
    generation: number,
  ): Promise<boolean> {
    const { affected } = await this.orm.update(
      {
        ...this.scopeWhere(scope),
        generation,
        state: "pending",
        subject: Not(IsNull()),
      },
      { state: "active" },
    );
    return affected === 1;
  }

  /** Revoke a pending or active generation. */
  async revoke(scope: WithinArtifactScope): Promise<void> {
    await this.orm.update(
      { ...this.scopeWhere(scope), state: In(["pending", "active"]) },
      { state: "revoked" },
    );
  }

  /** Mark the app's generation as being deleted, or record a deletion for an app without one. */
  async markDeleting(scope: WithinArtifactScope): Promise<void> {
    const where = this.scopeWhere(scope);
    await serializableTransaction(this.orm.manager, (manager) =>
      recordDeletion(manager, where),
    );
  }

  /** Delete a revoked generation; a deletion record stays until its app is deleted. */
  async discard(scope: WithinArtifactScope, generation: number): Promise<void> {
    await this.orm.delete({
      ...this.scopeWhere(scope),
      generation,
      state: "revoked",
    });
  }

  // ===========================================
  // Domain policy
  // ===========================================

  /** Scope to the owner's app, refusing an incomplete scope before any query is built. */
  protected scopeWhere({ ownerId, artifactId }: WithinArtifactScope): {
    ownerId: string;
    artifactId: string;
  } {
    if (!ownerId || !artifactId)
      throw new Error("App API client operations require an owner and an app");
    return { ownerId, artifactId };
  }

  /** Records carry no persistence-only fields. */
  protected toEntity(record: AppApiClientBinding): AppApiClientBinding {
    return record;
  }
}

/**
 * Within the caller's transaction, mark the app's generation as being deleted, or record a deletion
 * for an app without one. The caller has checked that the table exists.
 */
export async function recordDeletion(
  manager: EntityManager,
  { ownerId, artifactId }: WithinArtifactScope,
): Promise<void> {
  if (!ownerId || !artifactId)
    throw new Error("App API client operations require an owner and an app");
  const repository = manager.getRepository(AppApiClientBindingEntity);
  const { affected } = await repository.update(
    { ownerId, artifactId },
    { state: "deleting" },
  );
  if (affected) return;
  await repository.insert({
    ownerId,
    artifactId,
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    clientId: everythingAppClientId(artifactId),
    keycloakId: null,
    subject: null,
    generation: 1,
    state: "deleting",
  });
}
