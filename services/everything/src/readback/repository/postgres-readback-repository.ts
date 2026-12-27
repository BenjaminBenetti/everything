import { randomUUID } from "node:crypto";
import type { DataSource, FindOptionsWhere } from "typeorm";
import {
  BaseRepository,
  type OwnerScope,
} from "@everything/persistence/repository";
import { AgentEntity } from "../../agent/schema/agent-entity.js";
import { AgentNotFoundError } from "../../agent/error/agent-errors.js";
import { ReadbackChangedError } from "../error/readback-errors.js";
import type { ReadbackRepository } from "../interface/readback-repository.js";
import type {
  NamedVoice,
  ReadbackRecord,
  StoredReadback,
} from "../model/readback.js";
import {
  ReadbackEntity,
  ReadbackRewriteEntity,
} from "../schema/readback-entity.js";

/** Persist only playback preferences. Editing a voice never saves the teammate profile. */
export class PostgresReadbackRepository
  extends BaseRepository<StoredReadback, OwnerScope, ReadbackRecord>
  implements ReadbackRepository
{
  /** Bind the owner-scoped preference mapping. */
  constructor(database: DataSource) {
    super(database.getRepository(ReadbackEntity), { order: { id: "ASC" } });
  }

  /** Serialize first use, replacement and removal on the same owned parent. */
  async set(
    scope: OwnerScope,
    id: string,
    revision: string | null,
    voice: NamedVoice | null,
  ): Promise<void> {
    const where = { ...this.scopeWhere(scope), id };
    await this.orm.manager.transaction("READ COMMITTED", async (manager) => {
      const agent = await manager.getRepository(AgentEntity).findOne({
        where: { ownerId: scope.ownerId, id },
        select: { id: true },
        lock: { mode: "pessimistic_write" },
      });
      if (!agent) throw new AgentNotFoundError();
      const records = manager.getRepository(ReadbackEntity);
      const current = await records.findOneBy(where);
      if ((current?.revision ?? null) !== revision)
        throw new ReadbackChangedError();
      if (!voice) {
        await records.delete(where);
        return;
      }
      const rewrites = manager.getRepository(ReadbackRewriteEntity);
      if (current?.rewrite) await rewrites.delete(where);
      const { provider, voiceId, voiceName } = voice;
      const fields = {
        provider,
        voiceId,
        voiceName,
        legacySkipActions: true,
        revision: randomUUID(),
      };
      if (current) await records.update(where, fields);
      else await records.insert({ ...fields, id, ownerId: scope.ownerId });
      if (voice.rewriteActions === true)
        await rewrites.insert({
          id,
          ownerId: scope.ownerId,
          revision: fields.revision,
        });
    });
  }

  /** Refuse an absent owner even on a list. */
  protected scopeWhere({
    ownerId,
  }: OwnerScope): FindOptionsWhere<ReadbackRecord> {
    if (!ownerId) throw new Error("Readback requires an owner");
    return { ownerId };
  }

  /** Project only the marker, never the old verbatim playback preference. */
  protected toEntity({
    legacySkipActions: _legacy,
    rewrite,
    ...voice
  }: ReadbackRecord): StoredReadback {
    return { ...voice, rewriteActions: !!rewrite };
  }
}
