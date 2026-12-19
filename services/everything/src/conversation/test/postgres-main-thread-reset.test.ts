import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { PostgresAgentRepository } from "../../agent/repository/postgres-agent-repository.js";
import { AgentEntity } from "../../agent/schema/agent-entity.js";
import { PostgresAttachmentRepository } from "../../attachment/repository/postgres-attachment-repository.js";
import { AttachmentEntity } from "../../attachment/schema/attachment-entity.js";
import { allJobs } from "../../job/model/job.js";
import { PostgresJobRepository } from "../../job/repository/postgres-job-repository.js";
import { AgentJobEntity } from "../../job/schema/job-entity.js";
import { createApplicationDatabase } from "../../persistence/factory/application-database.js";
import { PostgresUpdateRepository } from "../../update/repository/postgres-update-repository.js";
import { PostgresMessageRepository } from "../repository/postgres-message-repository.js";
import { MessageEntity } from "../schema/message-entity.js";
import { ConversationSearchService } from "../service/conversation-search-service.js";

/** Share the conversation tests' explicit disposable PostgreSQL server, never an application database. */
const serverUrl = process.env.CONVERSATION_SEARCH_TEST_DATABASE_URL;

test(
  "reset is scoped, refuses changed history and active jobs, rolls back on staging failure and persists across reconnects",
  { skip: !serverUrl },
  async () => {
    const admin = new pg.Client({ connectionString: serverUrl });
    await admin.connect();
    const name = `conversation_reset_test_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE DATABASE "${name}"`);
    const address = new URL(serverUrl!);
    address.pathname = `/${name}`;
    const settings = {
      databaseUrl: address.href,
      databasePassword: decodeURIComponent(address.password),
    };
    let database = createApplicationDatabase(settings);
    try {
      await database.initialize();
      await database.runMigrations();
      const agents = new PostgresAgentRepository(database);
      let messages = new PostgresMessageRepository(database);
      const jobs = new PostgresJobRepository(database);
      const updates = new PostgresUpdateRepository(database);
      const profile = {
        name: "Avery",
        systemPrompt: "Plan projects.",
        avatarId: "avatar-03",
        inference: {
          provider: "openai-compatible",
          model: "o3-mini",
          effort: "high",
        },
      } as const;
      const owner = { ownerId: "owner" };
      const agentId = (await agents.create(owner, profile)).id;
      const scope = { ...owner, agentId };
      const other = {
        ...owner,
        agentId: (await agents.create(owner, profile)).id,
      };
      const foreign = {
        ownerId: "other",
        agentId: (await agents.create({ ownerId: "other" }, profile)).id,
      };
      const otherReply = await messages.deliver(other, "Unrelated teammate");
      const foreignReply = await messages.deliver(foreign, "Unrelated owner");
      const sent = randomUUID();
      const draft = randomUUID();
      await database.getRepository(AttachmentEntity).insert(
        [sent, draft].map((id) => ({
          id,
          agentId,
          name: "plan.txt",
          size: 4,
          inputSize: 4,
          received: 4,
          status: "ready" as const,
          kind: "text" as const,
          mediaType: "text/plain",
          path: `/workspace/${agentId}/attachments/${id}/plan.txt`,
          updatedAt: new Date().toISOString(),
        })),
      );
      await messages.append(scope, "user", "Original plan", [sent]);
      await database.getRepository(MessageEntity).insert(
        Array.from({ length: 100 }, () => ({
          id: randomUUID(),
          agentId,
          role: "user" as const,
          text: "Old page",
        })),
      );
      const seen = await messages.deliver(scope, "Seen plan");
      await updates.readMessages(scope, [seen.id]);
      const last = await messages.deliver(scope, "Unread plan");
      const cursor = (await messages.page(scope)).nextCursor!;
      assert.ok(cursor);
      const original = await database
        .getRepository(AgentEntity)
        .findOneByOrFail({ id: agentId });
      const forbidden = async () =>
        assert.fail("Refused resets must not touch Pi");
      await assert.rejects(
        messages.reset({ ...scope, ownerId: "other" }, last.id, forbidden),
        { code: "AGENT_NOT_FOUND" },
      );
      await assert.rejects(
        messages.reset({ ...scope, agentId: randomUUID() }, null, forbidden),
        { code: "AGENT_NOT_FOUND" },
      );
      await assert.rejects(messages.reset(scope, seen.id, forbidden), {
        code: "CONVERSATION_CHANGED",
      });

      const now = new Date().toISOString();
      const job = await jobs.create(scope, {
        name: "Weekly plan",
        instructions: "Plan the week",
        schedule: { type: "interval", seconds: 604800 },
        enabled: true,
        nextRunAt: now,
      });
      const { run } = await jobs.startNow(scope, job.id, now);
      await assert.rejects(messages.reset(scope, last.id, forbidden), {
        code: "CONVERSATION_BUSY",
      });
      await jobs.markRunning(allJobs, run.id, now);
      await assert.rejects(messages.reset(scope, last.id, forbidden), {
        code: "CONVERSATION_BUSY",
      });
      await jobs.finishRun(allJobs, run.id, {
        status: "completed",
        startedAt: now,
        finishedAt: now,
        error: null,
      });

      await assert.rejects(
        messages.reset(scope, last.id, async () => {
          throw new Error("stage failed");
        }),
        /stage failed/,
      );
      assert.equal(await messages.isEmpty(scope), false);
      assert.equal((await messages.page(scope)).nextCursor, cursor);
      assert.equal((await updates.seen(owner)).updates.length, 1);
      assert.equal((await updates.countUnread(owner)).unread, 2);
      await messages.reset(scope, last.id, async () => {
        // A second connection cannot admit a new turn or claim this job during Pi staging.
        const lock = { mode: "pessimistic_write", onLocked: "nowait" } as const;
        await assert.rejects(
          database.transaction((manager) =>
            manager
              .getRepository(AgentEntity)
              .findOne({ where: { id: agentId }, lock }),
          ),
          { code: "55P03" },
        );
        await assert.rejects(
          database.transaction((manager) =>
            manager
              .getRepository(AgentJobEntity)
              .findOne({ where: { id: job.id }, lock }),
          ),
          { code: "55P03" },
        );
        await database.transaction((manager) =>
          manager
            .getRepository(AgentEntity)
            .findOneOrFail({ where: { id: other.agentId }, lock }),
        );
      });
      await assert.rejects(messages.reset(scope, last.id, forbidden), {
        code: "CONVERSATION_CHANGED",
      });
      assert.equal(await messages.isEmpty(scope), true);
      assert.equal((await updates.seen(owner)).updates.length, 0);
      assert.deepEqual(await updates.countUnread(owner), {
        unread: 1,
        byAgent: { [other.agentId]: 1 },
      });
      assert.deepEqual(
        (await new PostgresAttachmentRepository(database).unsent(scope)).map(
          (attachment) => attachment.id,
        ),
        [draft],
      );
      assert.deepEqual(
        await database
          .getRepository(AgentEntity)
          .findOneByOrFail({ id: agentId }),
        original,
      );
      assert.deepEqual(await jobs.getById(scope, job.id), job);
      assert.equal((await jobs.runs(scope, job.id))[0]?.status, "completed");
      await database.destroy();
      database = createApplicationDatabase(settings);
      await database.initialize();
      messages = new PostgresMessageRepository(database);
      const empty = { messages: [], nextCursor: null };
      assert.deepEqual(await messages.page(scope), empty);
      assert.deepEqual(await messages.page(scope, cursor), empty);
      assert.deepEqual(await messages.neighbors(scope, last.id), {
        before: null,
        after: null,
      });
      assert.deepEqual(
        (
          await new ConversationSearchService(messages).search(scope, {
            query: "plan",
          })
        ).matches,
        [],
      );
      assert.equal((await messages.page(other)).messages[0]?.id, otherReply.id);
      assert.equal(
        (await messages.page(foreign)).messages[0]?.id,
        foreignReply.id,
      );
      await messages.reset(scope, null, async () => {});
      const fresh = await messages.append(scope, "user", "New message");
      await assert.rejects(messages.reset(scope, null, forbidden), {
        code: "CONVERSATION_CHANGED",
      });
      assert.deepEqual((await messages.page(scope)).messages, [fresh]);
    } finally {
      if (database.isInitialized) await database.destroy();
      await admin.query(`DROP DATABASE "${name}"`);
      await admin.end();
    }
  },
);
