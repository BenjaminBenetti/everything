import { randomUUID } from "node:crypto";
import type { DataSource } from "typeorm";
import { serializableTransaction } from "@everything/persistence/transaction";
import type { WithinArtifactScope } from "../../artifact/interface/artifact-repository.js";
import { PostgresArtifactRepository } from "../../artifact/repository/postgres-artifact-repository.js";
import type {
  StaticReleaseChanges,
  StaticReleaseStore,
} from "../interface/static-release-store.js";
import type { NewRevision } from "../model/revision.js";
import { StaticReleaseEntity } from "../schema/static-release-entity.js";
import { PostgresRevisionRepository } from "./postgres-revision-repository.js";

/** Persist the static release history and live state together after staging its bytes. */
export class PostgresStaticReleaseStore implements StaticReleaseStore {
  constructor(private readonly database: DataSource) {}

  commit(
    scope: WithinArtifactScope,
    changes: StaticReleaseChanges,
    revision?: NewRevision,
  ) {
    return serializableTransaction(this.database.manager, async (manager) => {
      const updated = await new PostgresArtifactRepository(manager).update(
        { ownerId: scope.ownerId },
        scope.artifactId,
        changes,
      );
      if (!updated)
        throw new Error("The artifact disappeared during its release");
      if (revision)
        await new PostgresRevisionRepository(manager).create(scope, revision);
      await manager.getRepository(StaticReleaseEntity).insert({
        ...scope,
        id: randomUUID(),
        release: changes.release,
        revision: changes.liveRevision,
        targetId: changes.targetId,
        siteIndex: changes.siteIndex,
      });
      return updated;
    });
  }
}
