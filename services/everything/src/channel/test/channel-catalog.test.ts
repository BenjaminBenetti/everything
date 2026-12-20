import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFile, cp, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PostgresCatalog } from "@everything/persistence/backup";
import { PostgresAgentRepository } from "../../agent/repository/postgres-agent-repository.js";
import { releaseCatalog } from "../../backup/adapter/release-catalog.js";
import { PostgresMessageRepository } from "../../conversation/repository/postgres-message-repository.js";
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

test(
  "restore exactly the preceding catalog or all channel tables with their sequence, never a mixed layout",
  { skip: skipDatabase },
  async (context) => {
    const root = await mkdtemp(join(tmpdir(), "channel-catalog-"));
    context.after(() => rm(root, { recursive: true, force: true }));
    const previous = join(root, "previous");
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
    const { Channels1793923200000 } =
      await import("../../persistence/migration/1793923200000-channels.js");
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
    const capture = releaseCatalog(source, false, "capture", key, local);
    await capture.capture(current);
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
    await rename(join(previous, "catalog"), join(root, "metadata"));
    await copyFile(join(current, "catalog"), join(previous, "catalog"));
    await assert.rejects(
      stage.stage(previous),
      /Incompatible database catalog/,
    );
    await stage.stage(current);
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

    // Historical migrations and direct chats also survive the explicit destructive down step.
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
