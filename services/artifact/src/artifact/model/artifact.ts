import type { OwnedEntity } from "@everything/persistence/entity";
import type {
  ArtifactAuthor,
  ArtifactKind,
  ArtifactVisibility,
} from "@everything/artifact-contracts";

/** A shared, linkable piece of work and the release that is live. */
export interface Artifact extends OwnedEntity {
  /** Digest of the remote static file index served for the live release. */
  readonly siteIndex?: string | null;
  /** Records predating placement belong to the local installation. */
  readonly targetId?: string;
  /** Retained until the previous workload and its credential copies have been retired. */
  readonly retiringTargetId?: string | null;
  readonly slug: string;
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly description: string;
  readonly updatedAt: string;
  readonly createdBy: ArtifactAuthor;
  readonly updatedBy: ArtifactAuthor;
  /** Number of the live release; 0 before anything is published or deployed. */
  readonly release: number;
  /** Live revision number of a static artifact. */
  readonly liveRevision: number | null;
  /** Release number of a dynamic artifact's live deployment. */
  readonly liveDeployment: number | null;
  /** Whether the published page or live deployment should be available. */
  readonly running: boolean;
  /** Size of a dynamic artifact's disk, fixed once the disk exists. */
  readonly diskGi: number | null;
  /** Who can open the app; private until its owner makes it public. */
  readonly visibility: ArtifactVisibility;
}

/** Stored columns of an artifact, with each author flattened into an ID and a name. */
export interface ArtifactRecord extends Omit<
  Artifact,
  "createdBy" | "updatedBy"
> {
  readonly createdById: string;
  readonly createdByName: string;
  readonly updatedById: string;
  readonly updatedByName: string;
}

/**
 * Fields a release or edit may change; each change records the main agent that made it. Visibility is
 * deliberately absent: only the owner's own visibility change sets it, so no release or edit can.
 */
export type ArtifactChanges = Partial<
  Pick<
    Artifact,
    | "title"
    | "description"
    | "release"
    | "siteIndex"
    | "targetId"
    | "retiringTargetId"
    | "liveRevision"
    | "liveDeployment"
    | "running"
    | "diskGi"
  >
> & { readonly updatedBy: ArtifactAuthor };
