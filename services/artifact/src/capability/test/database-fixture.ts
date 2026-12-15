import { randomUUID } from "node:crypto";
import pg from "pg";
import type { DataSource } from "typeorm";
import {
  defaultDeploymentSettings,
  type ArtifactCapability,
  type DeploymentResources,
} from "@everything/artifact-contracts";
import { PostgresArtifactRepository } from "../../artifact/repository/postgres-artifact-repository.js";
import { PostgresReleaseStore } from "../../deployment/repository/postgres-release-store.js";
import { createArtifactDatabase } from "../../persistence/factory/artifact-database.js";
import { AppApiNotReadyError } from "../error/app-api-client-errors.js";
import type {
  ReleaseCommitment,
  ScopedClientReader,
} from "../interface/app-api-readiness.js";
import type { AppApiScopeCheck } from "../service/app-api-activation.js";

/**
 * A real, disposable PostgreSQL server named by ARTIFACT_TEST_DATABASE_URL, for example
 * postgresql://postgres@127.0.0.1:55432/postgres with ARTIFACT_TEST_DATABASE_PASSWORD. Each test
 * creates and drops databases of its own. Without the variable these tests are skipped. The catalog
 * tests need `max_prepared_transactions` of at least 3.
 */
export const adminUrl = process.env.ARTIFACT_TEST_DATABASE_URL;
export const password = process.env.ARTIFACT_TEST_DATABASE_PASSWORD ?? "";
export const skip = adminUrl ? false : "set ARTIFACT_TEST_DATABASE_URL to run";

/** Something to clean up after a test. */
export interface Cleanup {
  after: (cleanup: () => Promise<void>) => void;
}

/** A client of the server's maintenance database; the caller ends it. */
export async function adminClient(): Promise<pg.Client> {
  const server = new URL(adminUrl!);
  const admin = new pg.Client({
    host: server.hostname,
    port: Number(server.port || "5432"),
    user: decodeURIComponent(server.username),
    database: server.pathname.slice(1),
    password,
  });
  await admin.connect();
  return admin;
}

/**
 * A migrated artifact database of its own, named `name` or a random one, with the service's regular
 * migrations only, as the service runs them at startup; dropped after the test.
 */
export async function migratedDatabase(
  context: Cleanup,
  name = `binding_test_${randomUUID().replaceAll("-", "")}`,
) {
  const admin = await adminClient();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(adminUrl!);
  url.pathname = `/${name}`;
  const source: DataSource = createArtifactDatabase({
    databaseUrl: url.toString(),
    databasePassword: password,
  });
  context.after(async () => {
    if (source.isInitialized) await source.destroy();
    // A prepared transaction a failed test left behind would keep the database open.
    for (const { gid } of (
      await admin.query(
        "SELECT gid FROM pg_prepared_xacts WHERE database = $1",
        [name],
      )
    ).rows as { gid: string }[]) {
      const own = new pg.Client({
        host: url.hostname,
        port: Number(url.port || "5432"),
        user: decodeURIComponent(url.username),
        database: name,
        password,
      });
      await own.connect();
      await own.query(`ROLLBACK PREPARED '${gid}'`);
      await own.end();
    }
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });
  await source.initialize();
  await source.runMigrations();
  return { source, name, records: records(source) };
}

/** Helpers that create apps and releases the way the service does. */
export function records(source: DataSource) {
  const artifacts = new PostgresArtifactRepository(source);
  const releases = new PostgresReleaseStore(source);
  const author = { id: "agent", name: "Ada" };
  return {
    artifacts,
    releases,
    author,
    /** A new app of an owner. */
    app: async (ownerId = "owner", kind: "dynamic" | "static" = "dynamic") => {
      const created = await artifacts.create(
        { ownerId },
        {
          slug: `app-${randomUUID().slice(0, 8)}`,
          kind,
          title: "App",
          description: "",
        },
        author,
      );
      return { ownerId, artifactId: created.id };
    },
    /** Commit release `release` with these capabilities, as the deployment service does. */
    deploy: async (
      scope: { ownerId: string; artifactId: string },
      release: number,
      capabilities: readonly ArtifactCapability[],
      options: {
        running?: boolean;
        revokeAppApiClient?: boolean;
        resources?: Partial<DeploymentResources>;
      } = {},
    ) =>
      releases.commit(scope, {
        grants: undefined,
        revokeApiKey: false,
        revokeAppApiClient:
          options.revokeAppApiClient ??
          !capabilities.includes("everything-api"),
        deployment: {
          release,
          author,
          build: 1,
          imageDigest: `sha256:${"a".repeat(64)}`,
          ...defaultDeploymentSettings,
          ...options.resources,
          capabilities,
        },
        changes: {
          release,
          liveDeployment: release,
          running: options.running ?? true,
          updatedBy: author,
        },
      }),
  };
}

/** A release commitment or reader with a fixed, changeable answer that counts its calls. */
export class Answer
  implements ReleaseCommitment, ScopedClientReader, AppApiScopeCheck
{
  calls = 0;
  constructor(public value: boolean) {}
  async committed() {
    this.calls++;
    return this.value;
  }
  async supports() {
    this.calls++;
    return this.value;
  }
  async requireAppApiScope() {
    this.calls++;
    if (!this.value) throw new AppApiNotReadyError("scope");
  }
}
