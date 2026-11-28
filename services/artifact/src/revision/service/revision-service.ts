import type { AppTarget } from "../../placement/interface/app-target.js";
import type { DeploymentTargets } from "../../placement/service/deployment-targets.js";
import type {
  ActivateRevisionInput,
  ArtifactAuthor,
  PublishRevisionInput,
} from "@everything/artifact-contracts";
import type { StaticReleaseStore } from "../interface/static-release-store.js";
import type { NewRevision } from "../model/revision.js";
import type { Artifact } from "../../artifact/model/artifact.js";
import type { ArtifactLock } from "../../artifact/service/artifact-lock.js";
import {
  requireLatestRelease,
  type ArtifactLookup,
} from "../../artifact/service/artifact-lookup.js";
import type { ContentStore } from "../../content/interface/content-store.js";
import {
  requireStoredContent,
  validateManifest,
} from "../../content/model/manifest.js";
import { RevisionNotFoundError } from "../error/revision-errors.js";
import type { RevisionRepository } from "../interface/revision-repository.js";
import { revisionRetention } from "../model/revision.js";

/** Publishes static artifact revisions and makes earlier ones live again. */
export class RevisionService {
  // ===========================================
  // Construction
  // ===========================================

  /** Inject storage, content, lookup, and the per-artifact lock. */
  constructor(
    private readonly releases: StaticReleaseStore,
    private readonly revisions: RevisionRepository,
    private readonly content: Pick<ContentStore, "sizes">,
    private readonly lookup: ArtifactLookup,
    private readonly lock: ArtifactLock,
    private readonly targets?: DeploymentTargets<AppTarget>,
  ) {}

  // ===========================================
  // Operations
  // ===========================================

  /** Store uploaded files as a new revision and make it live as the next release. */
  async publish(
    ownerId: string,
    actor: ArtifactAuthor,
    reference: string,
    input: PublishRevisionInput,
  ): Promise<Artifact> {
    const { id } = await this.lookup.resolveKind(ownerId, reference, "static");
    return this.lock.run(id, async () => {
      const artifact = await this.lookup.resolveKind(ownerId, id, "static");
      requireLatestRelease(artifact, input.basedOn);
      const manifest = validateManifest(input.files);
      requireStoredContent(
        manifest,
        await this.content.sizes(manifest.files.map((file) => file.sha256)),
      );
      const scope = { ownerId, artifactId: id };
      const number = (await this.revisions.latestNumber(scope)) + 1;
      const target = await this.targets?.selected();
      const siteIndex = await target?.content?.publish(
        id,
        number,
        manifest.files,
      );
      const updated = await this.release(
        ownerId,
        artifact,
        actor,
        number,
        target?.id,
        siteIndex,
        {
          targetId: target?.id ?? "local",
          number,
          author: actor,
          files: manifest.files,
          totalSize: manifest.totalSize,
        },
      );
      await this.revisions.prune(scope, revisionRetention, number);
      return updated;
    });
  }

  /** Make an earlier revision live as the next release. */
  async activate(
    ownerId: string,
    actor: ArtifactAuthor,
    reference: string,
    number: number,
    input: ActivateRevisionInput,
  ): Promise<Artifact> {
    const { id } = await this.lookup.resolveKind(ownerId, reference, "static");
    return this.lock.run(id, async () => {
      const artifact = await this.lookup.resolveKind(ownerId, id, "static");
      requireLatestRelease(artifact, input.basedOn);
      const revision = await this.revisions.findByNumber(
        { ownerId, artifactId: id },
        number,
      );
      if (!revision) throw new RevisionNotFoundError(number);
      const target = await this.targets?.selected();
      const siteIndex = await target?.content?.publish(
        id,
        number,
        revision.files,
      );
      return this.release(
        ownerId,
        artifact,
        actor,
        number,
        target?.id,
        siteIndex,
      );
    });
  }

  // ===========================================
  // Releases
  // ===========================================

  /** Point the artifact at the revision and advance its release number. */
  private async release(
    ownerId: string,
    artifact: Artifact,
    actor: ArtifactAuthor,
    revision: number,
    targetId = "local",
    siteIndex: string | null = null,
    newRevision?: NewRevision,
  ): Promise<Artifact> {
    return this.releases.commit(
      { ownerId, artifactId: artifact.id },
      {
        release: artifact.release + 1,
        liveRevision: revision,
        targetId,
        siteIndex,
        running: true,
        updatedBy: actor,
      },
      newRevision,
    );
  }
}
