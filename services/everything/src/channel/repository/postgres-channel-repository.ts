import { randomUUID } from "node:crypto";
import {
  In,
  IsNull,
  Not,
  type DataSource,
  type EntityManager,
  type FindOptionsWhere,
} from "typeorm";
import {
  BaseRepository,
  type OwnerScope,
} from "@everything/persistence/repository";
import { serializableTransaction } from "@everything/persistence/transaction";
import type { ChannelSettings } from "@everything/conversation-contracts/channel";
import { AgentNotFoundError } from "../../agent/error/agent-errors.js";
import type { AgentDefinition } from "../../agent/model/agent.js";
import { AgentEntity } from "../../agent/schema/agent-entity.js";
import {
  ChannelChangedError,
  ChannelNotFoundError,
} from "../error/channel-errors.js";
import type { ChannelRepository } from "../interface/channel-repository.js";
import {
  channelSettings,
  type ChannelDefinition,
  type ChannelScope,
} from "../model/channel.js";
import type { ChannelRecord } from "../model/channel-record.js";
import {
  ChannelEntity,
  ChannelMemberEntity,
} from "../schema/channel-entity.js";

/** Save channel settings and ordered membership under one owner, including on replacement. */
export class PostgresChannelRepository
  extends BaseRepository<ChannelDefinition, OwnerScope, ChannelRecord>
  implements ChannelRepository
{
  // ===========================================
  // Construction
  // ===========================================

  /** List every owned channel, newest first. */
  constructor(database: DataSource) {
    super(database.getRepository(ChannelEntity), {
      order: { createdAt: "DESC", id: "DESC" },
    });
  }

  // ===========================================
  // Operations
  // ===========================================

  /** Neither the channel nor any membership survives an invalid teammate. */
  async create(
    { ownerId }: OwnerScope,
    input: ChannelSettings,
  ): Promise<ChannelDefinition> {
    const { name, memberIds, followUpLimit } = channelSettings(input);
    return serializableTransaction(this.orm.manager, async (manager) => {
      const id = randomUUID();
      const channels = manager.getRepository(ChannelEntity);
      await channels.insert({
        id,
        ownerId,
        name,
        followUpLimit,
        revision: randomUUID(),
      });
      await this.replaceMembers(manager, { ownerId, channelId: id }, memberIds);
      return this.toEntity(await channels.findOneByOrFail({ id, ownerId }));
    });
  }

  /** Serialize edits with sends and reject stale revisions before changing any members. */
  async update(
    scope: ChannelScope,
    revision: string,
    input: ChannelSettings,
  ): Promise<ChannelDefinition> {
    const { name, memberIds, followUpLimit } = channelSettings(input);
    const where = { id: scope.channelId, ownerId: scope.ownerId };
    return serializableTransaction(this.orm.manager, async (manager) => {
      const channels = manager.getRepository(ChannelEntity);
      const current = await channels.findOne({
        where,
        loadEagerRelations: false,
        lock: { mode: "pessimistic_write" },
      });
      if (!current) throw new ChannelNotFoundError();
      if (current.revision !== revision) throw new ChannelChangedError();
      await this.replaceMembers(manager, scope, memberIds);
      await channels.update(where, {
        name,
        followUpLimit,
        revision: randomUUID(),
      });
      return this.toEntity(await channels.findOneByOrFail(where));
    });
  }

  /** A deleted teammate disappears through the foreign key even if an older roster is in memory. */
  async participants({
    ownerId,
    channelId,
  }: ChannelScope): Promise<readonly AgentDefinition[]> {
    const manager = this.orm.manager;
    const pairs = await manager.getRepository(ChannelMemberEntity).find({
      where: { ownerId, channelId, position: Not(IsNull()) },
      order: { position: "ASC" },
    });
    if (!pairs.length) return [];
    const agents = await manager.getRepository(AgentEntity).findBy({
      ownerId,
      id: In(pairs.map((pair) => pair.agentId)),
    });
    const byId = new Map(agents.map((agent) => [agent.id, agent]));
    return pairs.flatMap((pair) => byId.get(pair.agentId) ?? []);
  }

  /** Only these workspaces may have a private transcript for this channel. */
  async sessionOwners({
    ownerId,
    channelId,
  }: ChannelScope): Promise<readonly string[]> {
    const pairs = await this.orm.manager
      .getRepository(ChannelMemberEntity)
      .find({
        where: { ownerId, channelId },
        select: { agentId: true },
      });
    return pairs.map((pair) => pair.agentId);
  }

  // ===========================================
  // Membership
  // ===========================================

  /** Lock owned teammates in stable order. Null positions allow swaps without transient collisions. */
  private async replaceMembers(
    manager: EntityManager,
    { ownerId, channelId }: ChannelScope,
    ids: readonly string[],
  ): Promise<void> {
    const agents = await manager.getRepository(AgentEntity).find({
      where: { ownerId, id: In([...ids]) },
      select: { id: true },
      order: { id: "ASC" },
      lock: { mode: "pessimistic_read" },
    });
    if (agents.length !== ids.length) throw new AgentNotFoundError();
    const members = manager.getRepository(ChannelMemberEntity);
    const previous = await members.findBy({ ownerId, channelId });
    const known = new Set(previous.map((pair) => pair.agentId));
    if (previous.length)
      await members.update(
        { ownerId, channelId, position: Not(IsNull()) },
        { position: null },
      );
    for (const [position, agentId] of ids.entries()) {
      const where = { ownerId, channelId, agentId };
      if (known.has(agentId)) await members.update(where, { position });
      else await members.insert({ id: randomUUID(), ...where, position });
    }
  }

  // ===========================================
  // Domain policy
  // ===========================================

  /** Scope inherited listing, lookup and deletion to the caller. */
  protected scopeWhere({
    ownerId,
  }: OwnerScope): FindOptionsWhere<ChannelRecord> {
    return { ownerId };
  }

  /** Leave revoked memberships out of every public and runtime projection. */
  protected toEntity({
    members,
    ...channel
  }: ChannelRecord): ChannelDefinition {
    return {
      ...channel,
      memberIds: members
        .filter((member) => member.position !== null)
        .sort((a, b) => a.position! - b.position!)
        .map((member) => member.agentId),
    };
  }
}
