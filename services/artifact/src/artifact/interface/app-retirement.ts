import type { ArtifactAuthor } from "@everything/artifact-contracts";
import type { Artifact } from "../model/artifact.js";

/** What retiring an app changed, and the app as stored afterwards. */
export interface Retirement {
  readonly artifact: Artifact;
  /** Whether anything was changed, so the deletion has begun. */
  readonly started: boolean;
}

/** Takes a dynamic app out of service as its deletion begins, in one durable step. */
export interface AppRetirement {
  /**
   * In one transaction: stop and unpublish the app when `unpublish`, keeping its release number,
   * and record its deletion once the installation has adopted scoped app clients. Before adoption,
   * only the app's own record changes.
   */
  retire(
    artifact: Artifact,
    unpublish: boolean,
    actor: ArtifactAuthor,
  ): Promise<Retirement>;
}
