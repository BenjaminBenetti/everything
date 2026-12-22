import { DataSource } from "typeorm";
import { ArtifactEntity } from "../../artifact/schema/artifact-entity.js";
import { AppApiKeyEntity } from "../../capability/schema/app-api-key-entity.js";
import { AppApiClientBindingEntity } from "../../capability/schema/app-api-client-binding-entity.js";
import { BuildEntity } from "../../image/schema/build-entity.js";
import { DeploymentEntity } from "../../deployment/schema/deployment-entity.js";
import { RevisionEntity } from "../../revision/schema/revision-entity.js";
import {
  ViewGrantEntity,
  ViewPassEntity,
  ViewSessionEntity,
} from "../../viewing/schema/view-entities.js";
import { Artifacts1792022400000 } from "../migration/1792022400000-artifacts.js";
import { ViewPasses1792108800000 } from "../migration/1792108800000-view-passes.js";

import { StaticAppRunning1792195200000 } from "../migration/1792195200000-static-app-running.js";
import { AppCapabilities1792281600000 } from "../migration/1792281600000-app-capabilities.js";
import { AppApiKeys1792368000000 } from "../migration/1792368000000-app-api-keys.js";
import { AppCredentials1792627200000 } from "../migration/1792627200000-app-credentials.js";
import { CredentialValues1792713600000 } from "../migration/1792713600000-credential-values.js";
import { DeploymentMemory1797206400000 } from "../migration/1797206400000-deployment-memory.js";
import { DeploymentCpu1797292800000 } from "../migration/1797292800000-deployment-cpu.js";
import { ThreadResetPermission1797379200000 } from "../migration/1797379200000-thread-reset-permission.js";
import {
  CredentialBindingEntity,
  CredentialGenerationEntity,
  CredentialRecordEntity,
} from "../../credential/schema/credential-entities.js";

import { AppVisibility1792454400000 } from "../migration/1792454400000-app-visibility.js";

/** Connection settings for one PostgreSQL database. */
export interface DatabaseConnectionSettings {
  /** `postgresql://user@host:port/database`; the password is supplied separately. */
  readonly databaseUrl: string;
  readonly databasePassword: string;
}

/** Parse a connection URL into TypeORM's connection options. */
export function connectionOptions(settings: DatabaseConnectionSettings) {
  const address = new URL(settings.databaseUrl);
  return {
    type: "postgres" as const,
    host: address.hostname,
    port: Number(address.port || "5432"),
    database: address.pathname.slice(1),
    username: decodeURIComponent(address.username),
    password: settings.databasePassword,
    extra: { connectionTimeoutMillis: 5000 },
  };
}

/** Configure the service's own database with explicit migrations and no automatic schema changes. */
export function createArtifactDatabase(
  settings: DatabaseConnectionSettings,
): DataSource {
  return new DataSource({
    ...connectionOptions(settings),
    poolSize: 5,
    entities: [
      ArtifactEntity,
      RevisionEntity,
      BuildEntity,
      DeploymentEntity,
      ViewGrantEntity,
      ViewSessionEntity,
      ViewPassEntity,
      AppApiKeyEntity,
      // Its table exists only once the service adopts scoped app clients; its migration is deferred
      // (AppApiClientBindings1796515200000) and deliberately not listed below.
      AppApiClientBindingEntity,
      CredentialBindingEntity,
      CredentialRecordEntity,
      CredentialGenerationEntity,
    ],
    migrations: [
      Artifacts1792022400000,
      ViewPasses1792108800000,
      StaticAppRunning1792195200000,
      AppCapabilities1792281600000,
      AppApiKeys1792368000000,
      AppVisibility1792454400000,
      AppCredentials1792627200000,
      CredentialValues1792713600000,
      DeploymentMemory1797206400000,
      DeploymentCpu1797292800000,
      ThreadResetPermission1797379200000,
    ],
    migrationsTableName: "artifact_migrations",
    migrationsTransactionMode: "all",
    synchronize: false,
    dropSchema: false,
    logging: false,
    invalidWhereValuesBehavior: { null: "throw", undefined: "throw" },
  });
}
