import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  copyFile,
  mkdtemp,
  readdir,
  rm,
  writeFile,
  open,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DataSource, EntitySchema } from "typeorm";
import { PostgresDeploymentRepository } from "../../deployment/repository/postgres-deployment-repository.js";
import { DeploymentEntity } from "../../deployment/schema/deployment-entity.js";
import { DeploymentMemory1797206400000 } from "../../persistence/migration/1797206400000-deployment-memory.js";
import { DeploymentCpu1797292800000 } from "../../persistence/migration/1797292800000-deployment-cpu.js";
import { ThreadResetPermission1797379200000 } from "../../persistence/migration/1797379200000-thread-reset-permission.js";
import {
  records as recordFile,
  writeRecord,
} from "@everything/persistence/backup-records";
import { releaseCatalog } from "../adapter/release-catalog.js";
import { PostgresAppApiClientBindingRepository } from "../../capability/repository/postgres-app-api-client-binding-repository.js";
import {
  AppApiClientAdoptionRefused,
  appApiClientMigrationName,
} from "../../capability/schema/app-api-client-layout.js";
import { AppApiActivation } from "../../capability/service/app-api-activation.js";
import { ScopedClientFence } from "../../capability/service/scoped-client-fence.js";
import {
  Answer,
  migratedDatabase,
  skip,
} from "../../capability/test/database-fixture.js";

/** The files every archive of the previous release has, and only those. */
const baseFiles = [
  "app_api_keys.rows",
  "app_credential_bindings.rows",
  "app_credential_generations.rows",
  "artifact_builds.rows",
  "artifact_deployments.rows",
  "artifact_revisions.rows",
  "artifacts.rows",
  "catalog",
  "credential_records.rows",
];

/** The previous release's tables, in its catalog's order. */
const baseTables = [
  "artifacts",
  "artifact_revisions",
  "artifact_builds",
  "artifact_deployments",
  "app_api_keys",
  "credential_records",
  "app_credential_generations",
  "app_credential_bindings",
];

/** A private directory for archives, removed after the test. */
async function workspace(context: {
  after: (cleanup: () => Promise<void>) => void;
}) {
  const directory = await mkdtemp(join(tmpdir(), "app-api-catalog-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  let next = 0;
  return () => join(directory, `archive-${next++}`);
}

/** An operator's disposable source or stage database, as the offline catalog requires. */
const operatorName = (role: "source" | "stage") =>
  `backup_${role}_${randomBytes(16).toString("hex")}`;

/** Adopt the table as the service does on a first grant, with every check passing. */
async function adopt(source: DataSource) {
  await new AppApiActivation(
    source,
    new Answer(true),
    new Answer(true),
    new Answer(true),
    new Answer(true),
  ).requireIssuance();
}

/** Whether the table and its record exist, and the migration names in the order recorded. */
async function layout(source: DataSource) {
  const [row] = (await source.query(
    `SELECT to_regclass('public.app_api_client_bindings') IS NOT NULL AS present,
      (SELECT count(*)::int FROM public.artifact_migrations WHERE name = $1) AS recorded`,
    [appApiClientMigrationName],
  )) as { present: boolean; recorded: number }[];
  const migrations = (
    (await source.query(
      "SELECT name FROM public.artifact_migrations ORDER BY id",
    )) as { name: string }[]
  ).map((m) => m.name);
  return { ...row!, migrations };
}

/** The bindings of a database, by app, without IDs that differ by design. */
async function bindingRows(source: DataSource) {
  return (await source.query(
    "SELECT artifact_id, owner_id, client_id, keycloak_id, subject, generation, state FROM app_api_client_bindings ORDER BY artifact_id",
  )) as {
    artifact_id: string;
    owner_id: string;
    client_id: string;
    keycloak_id: string | null;
    subject: string | null;
    generation: number;
    state: string;
  }[];
}

/** The catalog header of an archive. */
async function header(directory: string) {
  for await (const record of recordFile(join(directory, "catalog")))
    return record;
  assert.fail("no header");
}

/** Restore an archive into the release database through the coordinator's two phases. */
async function restore(
  destination: DataSource,
  directory: string,
  committed: boolean | undefined,
  decide: "commit" | "abort" = "commit",
) {
  const catalog = releaseCatalog(
    destination,
    true,
    committed === undefined ? undefined : new Answer(committed),
  );
  const id = randomBytes(16).toString("hex");
  const vote = await catalog.stage(directory, { id });
  await catalog.resolve(id, decide === "commit", vote);
}

/** Preview an archive against the release database, which must change nothing. */
async function preview(destination: DataSource, directory: string) {
  await releaseCatalog(destination, true, new Answer(false)).stage(directory, {
    validate: true,
  });
}

/**
 * A source installation that adopted scoped clients: a running app with an active client, a stopped
 * app with a pending one, a revoked one, an app being deleted after its client was, and one being
 * deleted that never had one; plus a mapped-client app with no binding.
 */
async function adoptedSource(context: Parameters<typeof migratedDatabase>[0]) {
  const { source, records } = await migratedDatabase(
    context,
    operatorName("source"),
  );
  await adopt(source);
  const bindings = new PostgresAppApiClientBindingRepository(source);
  const running = await records.app();
  await records.deploy(running, 1, ["everything-api"]);
  const runningId = randomUUID();
  await bindings.reserve(running, runningId);
  await bindings.pin(running, 1, "subject-running");
  await bindings.activate(running, 1);
  const stopped = await records.app();
  await records.deploy(stopped, 1, ["everything-api"], { running: false });
  await bindings.reserve(stopped, randomUUID());
  await bindings.pin(stopped, 1, "subject-stopped");
  const revoked = await records.app();
  await records.deploy(revoked, 1, ["everything-api"]);
  await bindings.reserve(revoked, randomUUID());
  await bindings.revoke(revoked);
  const deleting = await records.app();
  await records.deploy(deleting, 1, ["everything-api"]);
  await bindings.reserve(deleting, randomUUID());
  await bindings.pin(deleting, 1, "subject-deleting");
  await bindings.activate(deleting, 1);
  await bindings.markDeleting(deleting);
  const neverHad = await records.app();
  await bindings.markDeleting(neverHad);
  const mapped = await records.app();
  await records.deploy(mapped, 1, ["everything-api"]);
  return {
    source,
    apps: { running, stopped, revoked, deleting, neverHad, mapped },
    runningId,
  };
}

test(
  "an installation that never adopted the table captures exactly the base catalog",
  { skip },
  async (context) => {
    const next = await workspace(context);
    const { source, records } = await migratedDatabase(
      context,
      operatorName("source"),
    );
    const app = await records.app();
    await records.deploy(app, 1, ["everything-api"]);
    const out = next();
    await releaseCatalog(source, false).capture(out);
    assert.deepEqual((await readdir(out)).sort(), baseFiles);
    // The expected header, built here from the database alone.
    const columns = async (table: string) =>
      (
        (await source.query(
          "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1",
          [table],
        )) as { column_name: string }[]
      )
        .map((c) => c.column_name)
        .filter(
          (c) => !(table === "artifact_builds" && c === "source_token_hash"),
        )
        .sort();
    const expected = JSON.stringify({
      version: 1,
      schema: await Promise.all(
        baseTables.map(async (table) => ({
          table,
          columns: await columns(table),
        })),
      ),
      migrations: (await layout(source)).migrations,
    });
    assert.equal(await header(out), expected);
    assert.doesNotMatch(
      expected,
      /app_api_client_bindings|AppApiClientBindings/,
    );
    // The fingerprint covers the same header and tables.
    assert.match(
      (await releaseCatalog(source, false).inspect()).revision,
      /^[0-9a-f]{64}$/,
    );
  },
);

test(
  "an adopted installation's archive carries intent only: fresh reserved IDs, no subjects, nothing revoked",
  { skip },
  async (context) => {
    const next = await workspace(context);
    const { source, apps, runningId } = await adoptedSource(context);
    const out = next();
    await releaseCatalog(source, false).capture(out);
    assert.deepEqual(
      (await readdir(out)).sort(),
      [...baseFiles, "app_api_client_bindings.rows"].sort(),
    );
    const parsed = JSON.parse(await header(out)) as {
      schema: { table: string }[];
      migrations: string[];
    };
    assert.deepEqual(
      parsed.schema.map((s) => s.table),
      [...baseTables, "app_api_client_bindings"],
    );
    assert.equal(parsed.migrations.at(-1), appApiClientMigrationName);
    const archived: Record<string, unknown>[] = [];
    for await (const record of recordFile(
      join(out, "app_api_client_bindings.rows"),
    ))
      archived.push(JSON.parse(record) as Record<string, unknown>);
    const byApp = new Map(archived.map((row) => [row.artifact_id, row]));
    assert.equal(byApp.size, 4);
    assert.equal(byApp.has(apps.revoked.artifactId), false);
    assert.equal(byApp.has(apps.mapped.artifactId), false);
    for (const app of [apps.running, apps.stopped]) {
      const row = byApp.get(app.artifactId)!;
      assert.equal(row.state, "pending");
      assert.equal(row.subject, null);
      assert.match(String(row.keycloak_id), /^[0-9a-f-]{36}$/);
    }
    assert.notEqual(byApp.get(apps.running.artifactId)!.keycloak_id, runningId);
    for (const app of [apps.deleting, apps.neverHad]) {
      const row = byApp.get(app.artifactId)!;
      assert.deepEqual(
        [row.state, row.keycloak_id, row.subject],
        ["deleting", null, null],
      );
    }
    assert.doesNotMatch(
      JSON.stringify(archived),
      /subject-running|subject-stopped|subject-deleting/,
    );
  },
);

/** Roll back to an actual previous schema and capture it with the corresponding TypeORM mapping. */
async function capturePrevious(
  source: DataSource,
  archive: string,
  version: "0.22" | "0.23" | "0.27",
  deferred: boolean,
) {
  await source.undoLastMigration();
  if (version !== "0.27") await source.undoLastMigration();
  if (version === "0.22") await source.undoLastMigration();
  if (deferred) await adopt(source);
  const { threadResetAllowed: _reset, ...withCpu } =
    DeploymentEntity.options.columns;
  const {
    cpuRequestMilli: _cpuRequest,
    cpuLimitMilli: _cpuLimit,
    ...withMemory
  } = withCpu;
  const {
    memoryRequestMi: _memoryRequest,
    memoryLimitMi: _memoryLimit,
    ...withoutMemory
  } = withMemory;
  const columns =
    version === "0.22"
      ? withoutMemory
      : version === "0.23"
        ? withMemory
        : withCpu;
  const legacy = new DataSource({
    ...source.options,
    entities: Object.values(source.options.entities!).map((entity) =>
      entity === DeploymentEntity
        ? new EntitySchema({ ...DeploymentEntity.options, columns })
        : entity,
    ),
    migrations: Object.values(source.options.migrations!).filter(
      (migration) =>
        migration !== ThreadResetPermission1797379200000 &&
        (version === "0.27" || migration !== DeploymentCpu1797292800000) &&
        (version !== "0.22" || migration !== DeploymentMemory1797206400000),
    ),
  });
  await legacy.initialize();
  try {
    await releaseCatalog(legacy, false).capture(archive);
  } finally {
    await legacy.destroy();
  }
}

/** A previous-release archive of one app with the Everything API. */
async function previousArchive(
  context: Parameters<typeof migratedDatabase>[0],
  next: () => string,
) {
  const old = await migratedDatabase(context, operatorName("source"));
  const app = await old.records.app();
  await old.records.deploy(app, 1, ["everything-api"]);
  const archive = next();
  await capturePrevious(old.source, archive, "0.22", false);
  return { app, archive };
}

test(
  "a previous-release archive restores into an installation that never adopted the table, which still hasn't",
  { skip },
  async (context) => {
    const next = await workspace(context);
    const { app, archive } = await previousArchive(context, next);
    const fresh = await migratedDatabase(context, "artifact");
    const before = await layout(fresh.source);
    await preview(fresh.source, archive);
    await restore(fresh.source, archive, false);
    assert.deepEqual(await layout(fresh.source), before);
    const deployment = await new PostgresDeploymentRepository(
      fresh.source,
    ).findByRelease(app, 1);
    assert.deepEqual(
      [
        deployment?.memoryRequestMi,
        deployment?.memoryLimitMi,
        deployment?.cpuRequestMilli,
        deployment?.cpuLimitMilli,
      ],
      [128, 512, 50, 1000],
    );
    assert.equal(
      (await fresh.source.query("SELECT id FROM artifacts"))[0].id,
      app.artifactId,
    );
  },
);

for (const version of ["0.22", "0.23", "0.27"] as const)
  for (const deferred of [false, true])
    test(
      `v${version} migration and restore ${deferred ? "with" : "without"} scoped clients preserve resources and reject mixed rows`,
      { skip },
      async (context) => {
        const next = await workspace(context);
        const { source, records } = await migratedDatabase(
          context,
          operatorName("source"),
        );
        const app = await records.app();
        await records.deploy(app, 1, []);
        await records.deploy(app, 2, [], {
          resources: {
            memoryRequestMi: 321,
            memoryLimitMi: 654,
            cpuRequestMilli: 225,
            cpuLimitMilli: 2400,
          },
        });
        const old = next();
        await capturePrevious(source, old, version, deferred);
        const oldHeader = await header(old);
        assert.doesNotMatch(
          oldHeader,
          /thread_reset_allowed|ThreadResetPermission/,
        );
        assert.equal(oldHeader.includes("DeploymentCpu"), version === "0.27");
        assert.equal(oldHeader.includes("AppApiClientBindings"), deferred);
        assert.equal(
          oldHeader.includes("DeploymentMemory"),
          version !== "0.22",
        );
        // Only archive imports can use historical layouts. The live database must be fully migrated.
        await assert.rejects(
          releaseCatalog(source, false).inspect(),
          /Unsupported database migrations/,
        );

        const destination = await migratedDatabase(context, "artifact");
        const history = async (db: DataSource) =>
          (await new PostgresDeploymentRepository(db).list(app)).map((row) => [
            row.release,
            row.memoryRequestMi,
            row.memoryLimitMi,
            row.cpuRequestMilli,
            row.cpuLimitMilli,
          ]);
        const upgraded = [
          version === "0.27"
            ? [2, 321, 654, 225, 2400]
            : version === "0.23"
              ? [2, 321, 654, 50, 1000]
              : [2, 128, 512, 50, 1000],
          [1, 128, 512, 50, 1000],
        ];
        await preview(destination.source, old);
        assert.deepEqual(await history(destination.source), []);
        assert.equal((await layout(destination.source)).present, false);
        await restore(destination.source, old, true);
        assert.deepEqual(await history(destination.source), upgraded);
        assert.equal((await layout(destination.source)).present, deferred);
        const applied = await source.runMigrations();
        assert.deepEqual(
          applied.map((m) => m.name),
          [
            ...(version === "0.22" ? [DeploymentMemory1797206400000.name] : []),
            ...(version === "0.27" ? [] : [DeploymentCpu1797292800000.name]),
            ThreadResetPermission1797379200000.name,
          ],
        );
        assert.deepEqual(await history(source), upgraded);
        for (const db of [source, destination.source])
          assert.deepEqual(
            (await db.getRepository(DeploymentEntity).findBy(app)).map(
              (row) => row.threadResetAllowed,
            ),
            [false, false],
          );

        await records.deploy(app, 3, [], {
          resources: {
            memoryRequestMi: 777,
            memoryLimitMi: 2048,
            cpuRequestMilli: 125,
            cpuLimitMilli: 1750,
          },
        });
        await records.deploy(app, 4, [], {
          resources: { cpuRequestMilli: 64000, cpuLimitMilli: 64000 },
        });
        const current = next();
        await releaseCatalog(source, false).capture(current);
        await preview(destination.source, current);
        await restore(destination.source, current, true);
        const expected = [
          [4, 128, 512, 64000, 64000],
          [3, 777, 2048, 125, 1750],
          ...upgraded,
        ];
        assert.deepEqual(await history(destination.source), expected);
        assert.equal(
          await new PostgresDeploymentRepository(
            destination.source,
          ).findByRelease({ ...app, ownerId: "another" }, 3),
          undefined,
        );

        // Both headers are recognized. Neither permits the other layout's deployment rows.
        const rows = "artifact_deployments.rows";
        const saved = next();
        await copyFile(join(old, rows), saved);
        await copyFile(join(current, rows), join(old, rows));
        await copyFile(saved, join(current, rows));
        for (const archive of [old, current]) {
          await assert.rejects(
            preview(destination.source, archive),
            /row does not match its schema/,
          );
          await assert.rejects(
            restore(destination.source, archive, true),
            /row does not match its schema/,
          );
        }
        assert.deepEqual(await history(destination.source), expected);
      },
    );

test(
  "catalogs preserve enabled reset capabilities and strip inactive legacy requests on export and import",
  { skip },
  async (context) => {
    const next = await workspace(context);
    const { source, records } = await migratedDatabase(
      context,
      operatorName("source"),
    );
    const app = await records.app();
    const deployments = new PostgresDeploymentRepository(source);
    const stored = source.getRepository(DeploymentEntity);
    const api = ["api-key", "everything-api"] as const;
    const pair = [...api, "teammate-thread-reset"] as const;
    await records.deploy(app, 1, api);
    await assert.rejects(
      stored.update({ ...app, release: 1 }, { threadResetAllowed: true }),
      /artifact_deployments_thread_reset_check/,
    );
    await records.deploy(app, 2, pair);
    await records.deploy(app, 3, pair);
    // Simulate the identical rows v0.28 stored for pending and revoked requests.
    await stored.update({ ...app, release: 2 }, { threadResetAllowed: false });
    assert.deepEqual(
      (await stored.findOneByOrFail({ ...app, release: 2 })).capabilities,
      pair,
    );
    assert.deepEqual(
      (await deployments.findByRelease(app, 2))?.capabilities,
      api,
    );
    const enabled = await deployments.findByRelease(app, 3);
    assert.deepEqual(enabled?.capabilities, pair);
    assert.equal("threadResetAllowed" in enabled!, false);
    assert.equal(
      await deployments.findByRelease({ ...app, ownerId: "other" }, 3),
      undefined,
    );

    const archive = next();
    await releaseCatalog(source, false).capture(archive);
    const path = join(archive, "artifact_deployments.rows");
    const rows: Record<string, unknown>[] = [];
    for await (const record of recordFile(path)) {
      const row = JSON.parse(record) as Record<string, unknown>;
      assert.deepEqual(row.capabilities, row.release === 3 ? pair : api);
      assert.equal(row.thread_reset_allowed, row.release === 3);
      rows.push(row);
    }
    assert.equal(rows.length, 3);
    const destination = await migratedDatabase(context, "artifact");
    const restored = new PostgresDeploymentRepository(destination.source);
    await preview(destination.source, archive);
    await restore(destination.source, archive, true);
    assert.deepEqual(await restored.list(app), await deployments.list(app));

    /** Replace the live deployment in the archive without changing its catalog layout. */
    async function replaceLive(changes: Record<string, unknown>) {
      const file = await open(path, "w");
      try {
        for (const row of rows)
          await writeRecord(
            file,
            JSON.stringify(row.release === 3 ? { ...row, ...changes } : row),
          );
      } finally {
        await file.close();
      }
    }
    // Older exports always cleared the flag. Names alone cannot recover access.
    await replaceLive({ thread_reset_allowed: false });
    await preview(destination.source, archive);
    await restore(destination.source, archive, true);
    assert.deepEqual((await restored.findByRelease(app, 3))?.capabilities, api);
    assert.deepEqual(
      (
        await destination.source
          .getRepository(DeploymentEntity)
          .findOneByOrFail({ ...app, release: 3 })
      ).capabilities,
      api,
    );

    // An archive cannot supply a flag alone, a coercible value or an invalid capability list.
    for (const fields of [
      { capabilities: api },
      { capabilities: ["teammate-thread-reset"] },
      { capabilities: [...pair, "teammate-thread-reset"] },
      { capabilities: [...pair, "unknown"] },
      { thread_reset_allowed: "true" },
    ]) {
      await replaceLive(fields);
      await assert.rejects(
        preview(destination.source, archive),
        /Invalid stored app capabilities/,
      );
      await assert.rejects(
        restore(destination.source, archive, true),
        /Invalid stored app capabilities/,
      );
    }
    assert.deepEqual((await restored.findByRelease(app, 3))?.capabilities, api);
  },
);

test(
  "PostgreSQL enforces both per-release resource ranges and request ceilings",
  { skip },
  async (context) => {
    const { records } = await migratedDatabase(context);
    const app = await records.app();
    for (const resources of [
      { memoryRequestMi: 0 },
      { memoryRequestMi: 513 },
      { memoryLimitMi: 65537 },
    ])
      await assert.rejects(
        records.deploy(app, 1, [], { resources }),
        /artifact_deployments_memory_check/,
      );
    for (const resources of [
      { cpuRequestMilli: 0 },
      { cpuRequestMilli: 1001 },
      { cpuLimitMilli: 64001 },
    ])
      await assert.rejects(
        records.deploy(app, 1, [], { resources }),
        /artifact_deployments_cpu_check/,
      );
  },
);

test(
  "a deployment catalog cannot skip or reorder migrations or mix resource columns between versions",
  { skip },
  async (context) => {
    const next = await workspace(context);
    const { source } = await migratedDatabase(context, operatorName("source"));
    const destination = await migratedDatabase(context, "artifact");
    const archive = next();
    await releaseCatalog(source, false).capture(archive);
    const original = await header(archive);
    const cpu = DeploymentCpu1797292800000.name;
    const memory = DeploymentMemory1797206400000.name;
    const reset = ThreadResetPermission1797379200000.name;
    // An empty table rules out rejection by row shape. The header must fail on its own.
    for (const [suffix, columns] of [
      [[cpu], ["memory_request_mi", "memory_limit_mi", "thread_reset_allowed"]],
      [[memory], ["thread_reset_allowed"]],
      [[memory], ["cpu_limit_milli", "thread_reset_allowed"]],
      [
        [memory],
        ["cpu_request_milli", "memory_limit_mi", "thread_reset_allowed"],
      ],
      [
        [memory, cpu],
        ["cpu_request_milli", "cpu_limit_milli", "thread_reset_allowed"],
      ],
      [[cpu, memory], ["thread_reset_allowed"]],
      [[memory, cpu], []],
      [[memory, cpu, reset], ["thread_reset_allowed"]],
      [[memory, reset, cpu], []],
    ] as const) {
      const changed = JSON.parse(original) as {
        migrations: string[];
        schema: { table: string; columns: string[] }[];
      };
      changed.migrations.splice(-3, 3, ...suffix);
      const table = changed.schema.find(
        (t) => t.table === "artifact_deployments",
      )!;
      const missing = new Set<string>(columns);
      table.columns = table.columns.filter((c) => !missing.has(c));
      const file = await open(join(archive, "catalog"), "w");
      try {
        await writeRecord(file, JSON.stringify(changed));
      } finally {
        await file.close();
      }
      await assert.rejects(
        preview(destination.source, archive),
        /Incompatible database catalog/,
      );
    }

    // A live catalog cannot present itself as an older archive either.
    await source.query(
      "ALTER TABLE artifact_deployments DROP COLUMN cpu_limit_milli",
    );
    await assert.rejects(
      releaseCatalog(source, false).inspect(),
      /Database columns need review/,
    );
    await source.query(
      "UPDATE artifact_migrations SET name = CASE name WHEN $1 THEN $2 ELSE $1 END WHERE name IN ($1, $2)",
      [memory, cpu],
    );
    await assert.rejects(
      releaseCatalog(source, false).inspect(),
      /Unsupported database migrations/,
    );
  },
);

test(
  "a previous-release archive restores into an adopted installation, replacing its bindings",
  { skip },
  async (context) => {
    const next = await workspace(context);
    const { archive } = await previousArchive(context, next);
    const adopted = await migratedDatabase(context, "artifact");
    await adopt(adopted.source);
    const own = await adopted.records.app();
    const bindings = new PostgresAppApiClientBindingRepository(adopted.source);
    await bindings.reserve(own, randomUUID());
    await bindings.pin(own, 1, "destination-subject");
    await bindings.activate(own, 1);
    await preview(adopted.source, archive);
    assert.equal((await bindingRows(adopted.source)).length, 1);
    await restore(adopted.source, archive, false);
    assert.deepEqual(await bindingRows(adopted.source), []);
    const after = await layout(adopted.source);
    assert.deepEqual([after.present, after.recorded], [true, 1]);
  },
);

test(
  "an adopted archive previews without change, and restores into an empty fresh installation only once its release is committed",
  { skip },
  async (context) => {
    const next = await workspace(context);
    const adopted = await adoptedSource(context);
    const { apps } = adopted;
    const archivePath = next();
    await releaseCatalog(adopted.source, false).capture(archivePath);
    const destination = await migratedDatabase(context, "artifact");
    const before = await layout(destination.source);
    assert.equal(before.present, false);
    const count = async () =>
      Number(
        (await destination.source.query("SELECT count(*) FROM artifacts"))[0]
          .count,
      );
    const prepared = async () =>
      (
        await destination.source.query(
          "SELECT count(*)::int AS n FROM pg_prepared_xacts WHERE database = current_database()",
        )
      )[0].n as number;

    // Preview reads it in transaction-local copies and changes nothing.
    await preview(destination.source, archivePath);
    assert.deepEqual(await layout(destination.source), before);
    assert.equal(await count(), 0);

    // Before the release is committed, or with no way to ask, the restore adopts nothing.
    for (const committed of [false, undefined]) {
      await assert.rejects(
        restore(destination.source, archivePath, committed),
        AppApiClientAdoptionRefused,
      );
      assert.deepEqual(await layout(destination.source), before);
      assert.equal(await count(), 0);
      assert.equal(await prepared(), 0);
    }

    // While an administrator's revert holds scoped clients for a rollback, the restore adopts nothing.
    const reverting = await ScopedClientFence.exclusive(destination.source);
    assert.ok(reverting);
    await assert.rejects(restore(destination.source, archivePath, true), {
      name: "AppApiClientAdoptionRefused",
      reason: "revert",
    });
    assert.deepEqual(await layout(destination.source), before);
    assert.equal(await count(), 0);
    assert.equal(await prepared(), 0);
    await reverting.release();

    // An aborted restore leaves it unadopted.
    await restore(destination.source, archivePath, true, "abort");
    assert.deepEqual(await layout(destination.source), before);
    assert.equal(await count(), 0);

    // A committed release adopts it in the restore's own transaction.
    await restore(destination.source, archivePath, true);
    const after = await layout(destination.source);
    assert.deepEqual([after.present, after.recorded], [true, 1]);
    assert.deepEqual(after.migrations.slice(0, -1), before.migrations);
    assert.equal(await count(), 6);
    const restored = new Map(
      (await bindingRows(destination.source)).map((row) => [
        row.artifact_id,
        row,
      ]),
    );
    assert.equal(restored.size, 4);
    for (const app of [apps.running, apps.stopped]) {
      const row = restored.get(app.artifactId)!;
      assert.equal(row.state, "pending");
      assert.equal(row.subject, null);
      assert.ok(row.keycloak_id);
    }
    for (const app of [apps.deleting, apps.neverHad])
      assert.deepEqual(
        [
          restored.get(app.artifactId)!.state,
          restored.get(app.artifactId)!.keycloak_id,
        ],
        ["deleting", null],
      );
    // The stopped app stays stopped, with its pending grant to complete on its next start.
    const [stopped] = await destination.source.query(
      "SELECT running FROM artifacts WHERE id = $1",
      [apps.stopped.artifactId],
    );
    assert.equal(stopped.running, false);
    // The service sees an adopted installation and resolves nothing until it provisions anew.
    const activation = new AppApiActivation(
      destination.source,
      new Answer(false),
      new Answer(true),
      new Answer(true),
      new Answer(true),
    );
    assert.equal(await activation.activated(), true);

    // The restored installation exports again, and that export restores into another fresh database.
    const again = next();
    await releaseCatalog(destination.source, true).capture(again);
    assert.deepEqual(
      (await readdir(again)).sort(),
      [...baseFiles, "app_api_client_bindings.rows"].sort(),
    );
    const restoredIds = new Set(
      [...restored.values()].map((row) => row.keycloak_id),
    );
    const stage = await migratedDatabase(context, operatorName("stage"));
    await releaseCatalog(stage.source, false).stage(again);
    const staged = await bindingRows(stage.source);
    assert.equal(staged.length, 4);
    for (const row of staged)
      assert.equal(
        row.keycloak_id === null || !restoredIds.has(row.keycloak_id),
        true,
        "every stage reserves new IDs",
      );
    const stagedLayout = await layout(stage.source);
    assert.deepEqual([stagedLayout.present, stagedLayout.recorded], [true, 1]);
  },
);
test(
  "an adopted archive restores into an adopted installation with fresh reserved IDs",
  { skip },
  async (context) => {
    const next = await workspace(context);
    const adopted = await adoptedSource(context);
    const out = next();
    await releaseCatalog(adopted.source, false).capture(out);
    const archived = new Map<unknown, unknown>();
    for await (const record of recordFile(
      join(out, "app_api_client_bindings.rows"),
    )) {
      const row = JSON.parse(record) as Record<string, unknown>;
      archived.set(row.artifact_id, row.keycloak_id);
    }
    const destination = await migratedDatabase(context, "artifact");
    await adopt(destination.source);
    await preview(destination.source, out);
    assert.deepEqual(await bindingRows(destination.source), []);
    // The release need not be asked: nothing is adopted.
    await restore(destination.source, out, false);
    const rows = await bindingRows(destination.source);
    assert.equal(rows.length, 4);
    for (const row of rows) {
      if (row.state === "deleting") assert.equal(row.keycloak_id, null);
      else {
        assert.equal(row.state, "pending");
        assert.notEqual(row.keycloak_id, archived.get(row.artifact_id));
      }
      assert.equal(row.subject, null);
    }
  },
);

test(
  "storage outside the two layouts, and archives that don't match them, still need review",
  { skip },
  async (context) => {
    const next = await workspace(context);
    // A recorded migration without its table, and a table without its record.
    const recordOnly = await migratedDatabase(context, operatorName("source"));
    await recordOnly.source.query(
      `INSERT INTO artifact_migrations ("timestamp", name) VALUES (1796515200000, $1)`,
      [appApiClientMigrationName],
    );
    await assert.rejects(
      releaseCatalog(recordOnly.source, false).capture(next()),
      /Unsupported database migrations/,
    );
    // The service refuses it too, and never adopts over it.
    const refusing = new AppApiActivation(
      recordOnly.source,
      new Answer(true),
      new Answer(true),
      new Answer(true),
      new Answer(true),
    );
    await assert.rejects(refusing.activated(), /needs review/);
    await assert.rejects(refusing.requireIssuance(), /needs review/);
    assert.equal((await layout(recordOnly.source)).present, false);
    const tableOnly = await migratedDatabase(context, operatorName("source"));
    await adopt(tableOnly.source);
    await tableOnly.source.query(
      "DELETE FROM artifact_migrations WHERE name = $1",
      [appApiClientMigrationName],
    );
    await assert.rejects(
      releaseCatalog(tableOnly.source, false).capture(next()),
      /Unsupported database migrations/,
    );
    // Any other table.
    const extra = await migratedDatabase(context, operatorName("source"));
    await adopt(extra.source);
    await extra.source.query("CREATE TABLE public.surprise (id uuid)");
    await assert.rejects(
      releaseCatalog(extra.source, false).capture(next()),
      /Database storage needs review/,
    );

    // An archive's header must be one of the two layouts this release knows.
    const adopted = await adoptedSource(context);
    const out = next();
    await releaseCatalog(adopted.source, false).capture(out);
    const destination = await migratedDatabase(context, "artifact");
    const tampered = next();
    await rm(tampered, { recursive: true, force: true });
    const { cp } = await import("node:fs/promises");
    await cp(out, tampered, { recursive: true });
    const head = JSON.parse(await header(out)) as { migrations: string[] };
    head.migrations.push("SomethingNewer1899999999999");
    const rest: string[] = [];
    let first = true;
    for await (const record of recordFile(join(out, "catalog"))) {
      if (!first) rest.push(record);
      first = false;
    }
    await rm(join(tampered, "catalog"));
    const file = await open(join(tampered, "catalog"), "wx", 0o600);
    await writeRecord(file, JSON.stringify(head));
    for (const record of rest) await writeRecord(file, record);
    await file.close();
    await assert.rejects(preview(destination.source, tampered), {
      message: "Incompatible database catalog.",
    });
    // Bindings in a previous-release archive, or an unknown file, are not recognized.
    const extraFile = next();
    await cp(out, extraFile, { recursive: true });
    await writeFile(join(extraFile, "surprise.rows"), "");
    await assert.rejects(preview(destination.source, extraFile), {
      message: "Unrecognized catalog contents.",
    });
    assert.equal((await layout(destination.source)).present, false);
  },
);

test(
  "the preview's transaction-local table has exactly the migration's columns, keys, and checks",
  { skip },
  async (context) => {
    const { source } = await migratedDatabase(context, operatorName("stage"));
    await adopt(source);
    const { appApiClientLayout } =
      await import("../../capability/schema/app-api-client-layout.js");
    const runner = source.createQueryRunner();
    await runner.connect();
    context.after(() => runner.release());
    await runner.startTransaction();
    try {
      await runner.query(
        "CREATE TEMP TABLE artifacts (LIKE public.artifacts INCLUDING ALL) ON COMMIT DROP",
      );
      await appApiClientLayout().preview(runner);
      /** Columns and constraint definitions of the table in a schema, comparable across schemas. */
      const shape = async (schema: string) => {
        const relation = `${schema}.app_api_client_bindings`;
        const columns = await runner.query(
          `SELECT attname AS name, format_type(atttypid, atttypmod) AS type, attnotnull AS required,
             pg_get_expr(d.adbin, d.adrelid) AS default
           FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
           WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY attname`,
          [relation],
        );
        const constraints = (
          (await runner.query(
            `SELECT contype AS kind, pg_get_constraintdef(oid) AS definition
             FROM pg_constraint WHERE conrelid = $1::regclass`,
            [relation],
          )) as { kind: string; definition: string }[]
        )
          .map(
            ({ kind, definition }) =>
              // The copy refers to the copy of `artifacts`, by design.
              `${kind} ${definition.replace(/(pg_temp(_\d+)?|public)\./g, "")}`,
          )
          .sort();
        return { columns, constraints };
      };
      const [temp] = await runner.query(
        "SELECT nspname FROM pg_namespace WHERE oid = pg_my_temp_schema()",
      );
      assert.deepEqual(await shape(temp.nspname), await shape("public"));
    } finally {
      await runner.rollbackTransaction();
    }
  },
);

test(
  "a preview refuses an adopted archive whose binding names an app it doesn't have",
  { skip },
  async (context) => {
    const next = await workspace(context);
    const adopted = await adoptedSource(context);
    const out = next();
    await releaseCatalog(adopted.source, false).capture(out);
    const { cp } = await import("node:fs/promises");
    const broken = next();
    await cp(out, broken, { recursive: true });
    const rows: string[] = [];
    for await (const record of recordFile(
      join(out, "app_api_client_bindings.rows"),
    ))
      rows.push(record);
    const orphan = randomUUID();
    const first = JSON.parse(rows[0]!) as Record<string, unknown>;
    rows[0] = JSON.stringify({
      ...first,
      artifact_id: orphan,
      client_id: `everything-app-${orphan}`,
    });
    await rm(join(broken, "app_api_client_bindings.rows"));
    const file = await open(
      join(broken, "app_api_client_bindings.rows"),
      "wx",
      0o600,
    );
    for (const row of rows) await writeRecord(file, row);
    await file.close();
    const destination = await migratedDatabase(context, "artifact");
    await assert.rejects(preview(destination.source, broken), /foreign key/);
    assert.equal((await layout(destination.source)).present, false);
    // The intact archive previews.
    await preview(destination.source, out);
  },
);
