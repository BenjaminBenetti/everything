import type { WithinArtifactScope } from "../../artifact/interface/artifact-repository.js";
import type {
  Artifact,
  ArtifactChanges,
} from "../../artifact/model/artifact.js";
import type { NewRevision } from "../model/revision.js";

/** The live pointer and the placement to remember for this particular activation. */
export interface StaticReleaseChanges extends ArtifactChanges {
  readonly release: number;
  readonly liveRevision: number;
  readonly targetId: string;
  readonly siteIndex: string | null;
}

/** Record a revision, its activation and the live pointer in a single transaction. */
export interface StaticReleaseStore {
  commit(
    scope: WithinArtifactScope,
    changes: StaticReleaseChanges,
    revision?: NewRevision,
  ): Promise<Artifact>;
}
