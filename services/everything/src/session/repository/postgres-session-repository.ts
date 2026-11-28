import {
  LessThanOrEqual,
  type DataSource,
  type EntityManager,
  type FindOptionsWhere,
} from "typeorm";
import {
  BaseRepository,
  type OwnerScope,
} from "@everything/persistence/repository";
import type {
  SessionRepository,
  SessionStore,
} from "../interface/session-repository.js";
import type { SessionScope, StoredSession } from "../model/stored-session.js";
import { SessionEntity } from "../schema/session-entity.js";

/** Store encrypted grants with the same scoped ORM defaults as other domains. */
export class PostgresSessionRepository
  extends BaseRepository<StoredSession, SessionScope>
  implements SessionRepository
{
  // ===========================================
  // Construction
  // ===========================================

  readonly withSession?: NonNullable<SessionStore["withSession"]>;

  /** Bind the session mapping and enable database row locking for the two enrolled listeners. */
  constructor(database: DataSource | EntityManager, shared = false) {
    super(database.getRepository(SessionEntity), {
      order: { createdAt: "ASC", id: "ASC" },
    });
    if (shared) this.withSession = this.lockSession;
  }

  // ===========================================
  // Operations
  // ===========================================

  /** Keep the row lock and all grant updates on the same transaction connection. */
  private async lockSession<T>(
    scope: SessionScope,
    id: string,
    operation: (store: SessionStore) => Promise<T>,
  ): Promise<T> {
    return this.orm.manager.transaction(async (manager) => {
      const row = manager.getRepository(SessionEntity);
      await row.findOne({
        where: { ...this.scopeWhere(scope), id },
        select: { id: true },
        lock: { mode: "pessimistic_write" },
      });
      return operation(new PostgresSessionRepository(manager));
    });
  }

  /** Insert a fresh capability; no plaintext handle is written to disk. */
  async create(
    scope: SessionScope,
    session: Omit<StoredSession, "tokenHash">,
  ): Promise<void> {
    this.scopeWhere(scope);
    await this.orm.insert({ ...session, tokenHash: scope.tokenHash });
  }

  /** Apply scope directly in the token rotation update. */
  async rotate(
    scope: SessionScope,
    id: string,
    encryptedGrant: string,
    expiresAt: Date,
  ): Promise<void> {
    if (!id) throw new Error("A session identifier is required");
    await this.orm.update(
      { ...this.scopeWhere(scope), id },
      { encryptedGrant, expiresAt },
    );
  }

  /** Clean up expired sessions only after verifying their owner through sign-in. */
  async pruneExpired({ ownerId }: OwnerScope, now: Date): Promise<void> {
    if (!ownerId) throw new Error("An owner is required");
    await this.orm.delete({ ownerId, expiresAt: LessThanOrEqual(now) });
  }

  // ===========================================
  // Domain policy
  // ===========================================

  /** Refuse missing capability scopes before any database operation. */
  protected scopeWhere({
    tokenHash,
  }: SessionScope): FindOptionsWhere<StoredSession> {
    if (!tokenHash) throw new Error("A session capability is required");
    return { tokenHash };
  }

  /** Preserve the encrypted record for the session service. */
  protected toEntity(record: StoredSession): StoredSession {
    return record;
  }
}
