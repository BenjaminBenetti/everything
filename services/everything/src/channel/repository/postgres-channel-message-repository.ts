import { randomUUID } from "node:crypto";
import {
  And,
  IsNull,
  LessThan,
  LessThanOrEqual,
  MoreThan,
  Not,
  type DataSource,
  type EntityManager,
  type FindOptionsWhere,
} from "typeorm";
import { BaseRepository } from "@everything/persistence/repository";
import { serializableTransaction } from "@everything/persistence/transaction";
import { messagePageSize } from "@everything/conversation-contracts";
import type { ChannelMessagePage } from "@everything/conversation-contracts/channel";
import { AgentNotFoundError } from "../../agent/error/agent-errors.js";
import { AgentEntity } from "../../agent/schema/agent-entity.js";
import {
  ChannelEmptyError,
  ChannelNotFoundError,
} from "../error/channel-errors.js";
import type {
  ChannelMessageRepository,
  ChannelWindow,
} from "../interface/channel-message-repository.js";
import {
  channelText,
  type ChannelScope,
  type MemberScope,
  type PublishedMessage,
} from "../model/channel.js";
import type { ChannelMessageRecord } from "../model/channel-record.js";
import {
  ChannelEntity,
  ChannelMemberEntity,
} from "../schema/channel-entity.js";
import { ChannelMessageEntity } from "../schema/channel-message-entity.js";

const empty: ChannelMessagePage = { messages: [], nextCursor: null };

/** Store deliberate publications only, without any reference to the direct message log. */
export class PostgresChannelMessageRepository
  extends BaseRepository<PublishedMessage, ChannelScope, ChannelMessageRecord>
  implements ChannelMessageRepository
{
  // ===========================================
  // Construction
  // ===========================================

  /** Use the database's insertion sequence to break ties between simultaneous posts. */
  constructor(database: DataSource) {
    super(database.getRepository(ChannelMessageEntity), {
      order: { sequence: "ASC" },
    });
  }

  // ===========================================
  // Publications
  // ===========================================

  /** An owner never supplies a teammate identity. */
  async post(scope: ChannelScope, text: string): Promise<PublishedMessage> {
    return this.append(scope, channelText(text));
  }

  /** Tool delivery is bound to the calling member. */
  async deliver(scope: MemberScope, text: string): Promise<PublishedMessage> {
    if (!scope.agentId) throw new AgentNotFoundError();
    return this.append(scope, channelText(text), scope.agentId);
  }

  /** Serialize insertion with edits, deletion and other sends before allocating a sequence. */
  private append(
    { ownerId, channelId }: ChannelScope,
    text: string,
    agentId?: string,
  ): Promise<PublishedMessage> {
    return serializableTransaction(this.orm.manager, async (manager) => {
      const channel = await manager.getRepository(ChannelEntity).findOne({
        where: { ownerId, id: channelId },
        loadEagerRelations: false,
        lock: { mode: "pessimistic_write" },
      });
      if (!channel) throw new ChannelNotFoundError();
      const member = await manager.getRepository(ChannelMemberEntity).findOne({
        where: {
          ownerId,
          channelId,
          position: Not(IsNull()),
          ...(agentId !== undefined ? { agentId } : {}),
        },
        lock: { mode: "pessimistic_read" },
      });
      if (!member)
        throw agentId === undefined
          ? new ChannelEmptyError()
          : new AgentNotFoundError();
      const sender =
        agentId === undefined
          ? null
          : await manager.getRepository(AgentEntity).findOne({
              where: { id: member.agentId, ownerId },
              select: { id: true, name: true, avatarId: true },
              lock: { mode: "pessimistic_read" },
            });
      if (agentId !== undefined && !sender) throw new AgentNotFoundError();
      const messages = manager.getRepository(ChannelMessageEntity);
      return this.toEntity(
        await messages.save(
          messages.create({
            id: randomUUID(),
            ownerId,
            channelId,
            text,
            senderId: sender?.id ?? null,
            senderName: sender?.name ?? null,
            senderAvatarId: sender?.avatarId ?? null,
          }),
        ),
      );
    });
  }

  // ===========================================
  // History
  // ===========================================

  /** The owner can still read history when the final teammate has been deleted. */
  page(scope: ChannelScope, before?: string): Promise<ChannelMessagePage> {
    return this.read(this.orm.manager, scope, before);
  }

  /** Resolve the membership and every cursor in the same snapshot, even during a roster change. */
  history(
    scope: MemberScope,
    window: ChannelWindow,
  ): Promise<ChannelMessagePage> {
    return this.orm.manager.transaction("REPEATABLE READ", async (manager) => {
      const { ownerId, channelId, agentId } = scope;
      if (
        !(await manager
          .getRepository(ChannelMemberEntity)
          .existsBy({ ownerId, channelId, agentId, position: Not(IsNull()) }))
      )
        throw new AgentNotFoundError();
      return this.read(manager, scope, window.before, window);
    });
  }

  /** Invalid cursors cannot reach another log. A missing private checkpoint replays public history. */
  private async read(
    manager: EntityManager,
    scope: ChannelScope,
    before?: string,
    window?: ChannelWindow,
  ): Promise<ChannelMessagePage> {
    const messages = manager.getRepository(ChannelMessageEntity);
    const where = this.scopeWhere(scope);
    const cursor = async (id: string) =>
      (
        await messages.findOne({
          where: { ...where, id },
          select: { sequence: true },
        })
      )?.sequence;
    const bounds = [];
    if (before) {
      const end = await cursor(before);
      if (!end) return empty;
      bounds.push(LessThan(end));
    }
    if (window) {
      const through = await cursor(window.through);
      if (!through) return empty;
      bounds.push(LessThanOrEqual(through));
      if (window.after) {
        const start = await cursor(window.after);
        if (start) bounds.push(MoreThan(start));
      }
    }
    const rows = await messages.find({
      where: {
        ...where,
        ...(bounds.length ? { sequence: And(...bounds) } : {}),
      },
      order: { sequence: "DESC" },
      take: messagePageSize + 1,
    });
    const page = rows
      .slice(0, messagePageSize)
      .reverse()
      .map((row) => this.toEntity(row));
    return {
      messages: page,
      nextCursor: rows.length > messagePageSize ? page[0]!.id : null,
    };
  }

  // ===========================================
  // Domain policy
  // ===========================================

  /** Composite foreign keys guarantee the channel itself has this same owner. */
  protected scopeWhere({
    ownerId,
    channelId,
  }: ChannelScope): FindOptionsWhere<ChannelMessageRecord> {
    return { ownerId, channelId };
  }

  /** Return only stable public attribution and text, never the database sequence. */
  protected toEntity(record: ChannelMessageRecord): PublishedMessage {
    const { id, text, createdAt, senderId, senderName, senderAvatarId } =
      record;
    return {
      id,
      text,
      createdAt,
      sender:
        senderId === null
          ? null
          : { id: senderId, name: senderName!, avatarId: senderAvatarId! },
    };
  }
}
