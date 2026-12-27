import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFile, cp, mkdtemp, open, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PostgresCatalog } from "@everything/persistence/backup";
import { records, writeRecord } from "@everything/persistence/backup-records";
import { PostgresAgentRepository } from "../../agent/repository/postgres-agent-repository.js";
import { releaseCatalog } from "../../backup/adapter/release-catalog.js";
import { PostgresMessageRepository } from "../../conversation/repository/postgres-message-repository.js";
import { Channels1793923200000 } from "../../persistence/migration/1793923200000-channels.js";
import { AgentReadback1794009600000 } from "../../persistence/migration/1794009600000-agent-readback.js";
import { ReadbackRewrite1794096000000 } from "../../persistence/migration/1794096000000-readback-rewrite.js";
import { PostgresReadbackRepository } from "../../readback/repository/postgres-readback-repository.js";
import { ReadbackEntity } from "../../readback/schema/readback-entity.js";
import { PostgresChannelRepository } from "../repository/postgres-channel-repository.js";
import { PostgresChannelMessageRepository } from "../repository/postgres-channel-message-repository.js";
import { channelDatabase, skipDatabase } from "./channel-database.js";

/** The v0.25.0 catalog in its original order, captured on the actual prior migrations. */
const preceding = {
  migrations: "everything_migrations",
  exclude: ["browser_sessions"],
  tables: [
    { name: "agents" },
    { name: "messages", sequence: "sequence" },
    { name: "attachments" },
    { name: "general_settings" },
    { name: "workspace_interactions" },
    { name: "updates", sequence: "sequence" },
    { name: "agent_jobs" },
    { name: "agent_job_runs" },
    { name: "keys" },
    { name: "provider_connections" },
  ],
};

/** Preserve actual v0.29 and v0.30 table order when capturing the historical schemas. */
const beforeReadback = {
  ...preceding,
  tables: [
    ...preceding.tables.slice(0, -2),
    { name: "channels" },
    { name: "channel_members" },
    { name: "channel_messages", sequence: "sequence" },
    ...preceding.tables.slice(-2),
  ],
};
const beforeRewrite = {
  ...preceding,
  tables: [
    ...beforeReadback.tables.slice(0, -2),
    { name: "agent_readback" },
    ...beforeReadback.tables.slice(-2),
  ],
};

test(
  "restore pre-channel, channel, legacy voice and opt-in catalogs with sequences, never a mixed layout",
  { skip: skipDatabase },
  async (context) => {
    const root = await mkdtemp(join(tmpdir(), "channel-catalog-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const previous = join(root, "previous");
    const beforeVoice = join(root, "before-voice");
    const legacy = join(root, "legacy-voice");
    const current = join(root, "current");
    const mixed = join(root, "mixed");
    const key = randomBytes(32).toString("base64url");
    const local = randomBytes(32).toString("base64");
    const owner = { ownerId: "fixture-owner" };
    const source = await channelDatabase(context, "source", true);
    const accounts = new PostgresAgentRepository(source);
    const agent = await accounts.create(owner, {
      name: "Avery",
      systemPrompt: "A",
    });
    const direct = new PostgresMessageRepository(source);
    const dm = await direct.append(
      { ...owner, agentId: agent.id },
      "user",
      "Only direct",
    );
    await new PostgresCatalog(source, preceding).capture(previous);

    const shadow = await channelDatabase(context, "stage");
    const restore = releaseCatalog(shadow, false, "stage", key, local);
    await restore.stage(previous);
    assert.deepEqual(
      await new PostgresChannelRepository(shadow).list(owner),
      [],
    );
    assert.deepEqual(
      (
        await new PostgresMessageRepository(shadow).page({
          ...owner,
          agentId: agent.id,
        })
      ).messages,
      [dm],
    );
    await assert.rejects(restore.stage(previous), /empty shadow/);

    // Migrate the same saved owner and direct chat forward before adding channel data.
    source.migrations.push(new Channels1793923200000());
    const applied = await source.runMigrations();
    assert.deepEqual(
      applied.map((migration) => migration.name),
      ["Channels1793923200000"],
    );
    const channels = new PostgresChannelRepository(source);
    const messages = new PostgresChannelMessageRepository(source);
    const draft = { name: "Planning", memberIds: [agent.id], followUpLimit: 8 };
    const channel = await channels.create(owner, draft);
    const scope = { ...owner, channelId: channel.id };
    await messages.post(scope, "One");
    await messages.deliver({ ...scope, agentId: agent.id }, "Two");
    const dropped = await channels.create(owner, draft);
    await messages.post({ ...owner, channelId: dropped.id }, "Deleted");
    await channels.delete(owner, dropped.id);
    // The v0.29.0 archive has every channel table and no voice table.
    await new PostgresCatalog(source, beforeReadback).capture(beforeVoice);
    source.migrations.push(new AgentReadback1794009600000());
    assert.deepEqual(
      (await source.runMigrations()).map((migration) => migration.name),
      ["AgentReadback1794009600000"],
    );
    const prior = await channelDatabase(context, "stage");
    await releaseCatalog(prior, false, "stage", key, local).stage(beforeVoice);
    assert.deepEqual(
      await new PostgresReadbackRepository(prior).list(owner),
      [],
    );
    assert.deepEqual(
      await new PostgresChannelMessageRepository(prior).page(scope),
      await messages.page(scope),
    );
    // Capture both old choices on the genuine pre-rewrite schema, before applying the new migration.
    const second = await accounts.create(owner, {
      name: "Kai",
      systemPrompt: "B",
    });
    const voice = {
      provider: "grok" as const,
      voiceId: "fixture.01",
      voiceName: "Test",
    };
    const revision = randomUUID();
    await source.getRepository(ReadbackEntity).insert([
      { ...owner, ...voice, id: agent.id, revision, legacySkipActions: false },
      {
        ...owner,
        ...voice,
        id: second.id,
        revision: randomUUID(),
        legacySkipActions: true,
      },
    ]);
    await new PostgresCatalog(source, beforeRewrite).capture(legacy);
    source.migrations.push(new ReadbackRewrite1794096000000());
    assert.deepEqual(
      (await source.runMigrations()).map((migration) => migration.name),
      ["ReadbackRewrite1794096000000"],
    );
    const voices = new PostgresReadbackRepository(source);
    const upgraded = await voices.list(owner);
    assert.deepEqual(
      upgraded.map((saved) => saved.rewriteActions),
      [false, false],
    );
    const fromLegacy = await channelDatabase(context, "stage");
    await releaseCatalog(fromLegacy, false, "stage", key, local).stage(legacy);
    assert.deepEqual(
      await new PostgresReadbackRepository(fromLegacy).list(owner),
      upgraded,
    );

    await voices.set(owner, agent.id, revision, {
      ...voice,
      rewriteActions: true,
    });
    assert.equal((await voices.getById(owner, agent.id))?.rewriteActions, true);
    await releaseCatalog(source, false, "capture", key, local).capture(current);
    const restored = await channelDatabase(context, "stage");
    const stage = releaseCatalog(restored, false, "stage", key, local);
    await assert.rejects(stage.capture(join(root, "refused")), /isolated/);
    await cp(previous, mixed, { recursive: true });
    await copyFile(
      join(current, "channels.rows"),
      join(mixed, "channels.rows"),
    );
    await assert.rejects(stage.stage(mixed), /Unrecognized catalog/);
    for (const table of ["channel_members", "channel_messages"]) {
      await copyFile(
        join(current, table + ".rows"),
        join(mixed, table + ".rows"),
      );
    }
    await assert.rejects(stage.stage(mixed), /Incompatible database catalog/);
    // A marker file alone must never turn a v0.30 choice into consent.
    await copyFile(
      join(current, "agent_readback_rewrite.rows"),
      join(legacy, "agent_readback_rewrite.rows"),
    );
    await assert.rejects(stage.stage(legacy), /Incompatible database catalog/);
    // Adding a voice file to a genuine v0.29.0 header must not upgrade the archive.
    await copyFile(
      join(current, "agent_readback.rows"),
      join(beforeVoice, "agent_readback.rows"),
    );
    await assert.rejects(
      stage.stage(beforeVoice),
      /Incompatible database catalog/,
    );
    await copyFile(join(current, "catalog"), join(mixed, "catalog"));
    await assert.rejects(stage.stage(mixed), /Incompatible database catalog/);
    await rename(join(previous, "catalog"), join(root, "metadata"));
    await copyFile(join(current, "catalog"), join(previous, "catalog"));
    await assert.rejects(
      stage.stage(previous),
      /Incompatible database catalog/,
    );
    await stage.stage(current);
    assert.deepEqual(
      await new PostgresReadbackRepository(restored).list(owner),
      await voices.list(owner),
    );
    assert.deepEqual(
      await new PostgresChannelRepository(restored).list(owner),
      [channel],
    );
    const history = new PostgresChannelMessageRepository(restored);
    assert.deepEqual(await history.page(scope), await messages.page(scope));
    await history.post(scope, "Four");
    assert.deepEqual(
      await restored.query(
        "SELECT sequence::text AS n FROM channel_messages ORDER BY sequence::bigint",
      ),
      [{ n: "1" }, { n: "2" }, { n: "4" }],
    );

    // Each explicit down step removes only the features it added.
    await source.undoLastMigration();
    assert.deepEqual(
      await source.query(
        "SELECT to_regclass('agent_readback_rewrite') AS name",
      ),
      [{ name: null }],
    );
    assert.equal(
      (
        await source.getRepository(ReadbackEntity).find({
          where: owner,
          loadEagerRelations: false,
        })
      ).length,
      2,
    );
    await source.undoLastMigration();
    assert.deepEqual(
      await source.query("SELECT to_regclass('agent_readback') AS name"),
      [{ name: null }],
    );
    assert.deepEqual(await channels.list(owner), [channel]);
    await source.undoLastMigration();
    assert.deepEqual(
      await source.query("SELECT to_regclass('channels') AS name"),
      [{ name: null }],
    );
    assert.deepEqual(
      (await direct.page({ ...owner, agentId: agent.id })).messages,
      [dm],
    );
  },
);

test(
  "release preview enforces owner keys and earlier catalogs clear new tables atomically",
  { skip: skipDatabase || process.env.CHANNELS_TEST_PREPARED !== "1" },
  async (context) => {
    const root = await mkdtemp(join(tmpdir(), "channel-preview-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const previous = join(root, "previous");
    const current = join(root, "current");
    const corrupt = join(root, "corrupt");
    const key = randomBytes(32).toString("base64url");
    const local = randomBytes(32).toString("base64");
    const owner = { ownerId: "fixture-owner" };

    const old = await channelDatabase(context, "source", true);
    const priorAgent = await new PostgresAgentRepository(old).create(owner, {
      name: "Old roster",
      systemPrompt: "Prior release",
    });
    await new PostgresCatalog(old, preceding).capture(previous);
    const legacy = join(root, "legacy");
    old.migrations.push(
      new Channels1793923200000(),
      new AgentReadback1794009600000(),
    );
    await old.runMigrations();
    await old.getRepository(ReadbackEntity).insert({
      ...owner,
      id: priorAgent.id,
      revision: randomUUID(),
      provider: "grok",
      voiceId: "fixture.01",
      voiceName: "Legacy",
      legacySkipActions: false,
    });
    await new PostgresCatalog(old, beforeRewrite).capture(legacy);
    const source = await channelDatabase(context);
    const agent = await new PostgresAgentRepository(source).create(owner, {
      name: "Maya",
      systemPrompt: "Current release",
    });
    const channel = await new PostgresChannelRepository(source).create(owner, {
      name: "Release",
      memberIds: [agent.id],
      followUpLimit: 128,
    });
    const scope = { ...owner, channelId: channel.id };
    const messages = new PostgresChannelMessageRepository(source);
    await messages.post(scope, "One");
    await messages.deliver({ ...scope, agentId: agent.id }, "Two");
    await new PostgresReadbackRepository(source).set(owner, agent.id, null, {
      provider: "xai",
      voiceId: "fixture.02",
      voiceName: "Test",
      rewriteActions: true,
    });
    await releaseCatalog(source, false, "capture", key, local).capture(current);

    const destination = await channelDatabase(context, "release");
    const channels = new PostgresChannelRepository(destination);
    const history = new PostgresChannelMessageRepository(destination);
    const before = await new PostgresAgentRepository(destination).create(
      owner,
      { name: "Existing", systemPrompt: "Preserve on rollback" },
    );
    const existing = await channels.create(owner, {
      name: "Keep",
      memberIds: [before.id],
      followUpLimit: 0,
    });
    const catalog = releaseCatalog(destination, true, "stage", key, local);
    const preview = releaseCatalog(destination, true, "validate", key, local);
    const original = await catalog.inspect();
    await preview.stage(previous, { validate: true });
    await preview.stage(legacy, { validate: true });
    await preview.stage(current, { validate: true });

    // The preview must check the same composite owner constraints as the durable tables.
    await cp(current, corrupt, { recursive: true });
    for (const file of [
      "channel_members.rows",
      "agent_readback.rows",
      "agent_readback_rewrite.rows",
    ]) {
      const output = await open(join(corrupt, file), "w");
      try {
        for await (const row of records(join(current, file))) {
          await writeRecord(
            output,
            JSON.stringify({ ...JSON.parse(row), owner_id: "another-owner" }),
          );
        }
      } finally {
        await output.close();
      }
      await assert.rejects(preview.stage(corrupt, { validate: true }), {
        code: "23503",
      });
      assert.deepEqual(await catalog.inspect(), original);
      await copyFile(join(current, file), join(corrupt, file));
    }

    /** Resolve only the vote this test obtained in its fresh database. */
    async function replace(archive: string, commit: boolean) {
      const id = randomBytes(16).toString("hex");
      const vote = await catalog.stage(archive, { id });
      try {
        assert.ok(vote);
        await catalog.resolve(id, commit, vote);
      } catch (error) {
        await catalog.resolve(id, false);
        throw error;
      }
    }
    await replace(current, false);
    assert.deepEqual(await catalog.inspect(), original);
    assert.deepEqual(await channels.list(owner), [existing]);
    await replace(current, true);
    assert.deepEqual(await channels.list(owner), [channel]);
    assert.deepEqual(await history.page(scope), await messages.page(scope));
    await history.post(scope, "Three");
    assert.deepEqual(
      (await history.page(scope)).messages.map((message) => message.text),
      ["One", "Two", "Three"],
    );

    // Restoring an archive from before channels clears all new tables in the same transaction.
    await replace(previous, false);
    const voices = new PostgresReadbackRepository(destination);
    assert.equal((await voices.getById(owner, agent.id))?.rewriteActions, true);
    assert.deepEqual(await channels.list(owner), [channel]);
    await replace(legacy, true);
    assert.equal(
      (await voices.getById(owner, priorAgent.id))?.rewriteActions,
      false,
    );
    await replace(current, true);
    assert.equal((await voices.getById(owner, agent.id))?.rewriteActions, true);
    await replace(previous, true);
    assert.deepEqual(await voices.list(owner), []);
    assert.deepEqual(await channels.list(owner), []);
    assert.deepEqual(await history.list(scope), []);
    assert.deepEqual(
      (await new PostgresAgentRepository(destination).list(owner)).map(
        (agent) => agent.name,
      ),
      ["Old roster"],
    );
  },
);
