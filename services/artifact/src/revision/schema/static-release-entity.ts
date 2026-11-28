import { EntitySchema } from "typeorm";
import type { OwnedEntity } from "@everything/persistence/entity";
import { baseColumns } from "@everything/persistence/schema";

/** Placement of one static release, including reactivations of an earlier revision. */
interface StaticRelease extends OwnedEntity {
  readonly artifactId: string;
  readonly release: number;
  readonly revision: number;
  readonly targetId: string;
  readonly siteIndex: string | null;
}

export const StaticReleaseEntity = new EntitySchema<StaticRelease>({
  name: "StaticRelease",
  tableName: "artifact_static_releases",
  columns: {
    ...baseColumns,
    ownerId: { name: "owner_id", type: "text" },
    artifactId: { name: "artifact_id", type: "uuid" },
    release: { type: "integer" },
    revision: { type: "integer" },
    targetId: { name: "target_id", type: "text" },
    siteIndex: { name: "site_index", type: "text", nullable: true },
  },
  uniques: [{ columns: ["artifactId", "release"] }],
});
