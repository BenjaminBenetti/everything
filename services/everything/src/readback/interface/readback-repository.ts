import type {
  OwnerScope,
  Repository,
} from "@everything/persistence/repository";
import type { NamedVoice, StoredReadback } from "../model/readback.js";

/** Bind changes to the exact choice the owner is editing. */
export interface ReadbackRepository extends Repository<
  StoredReadback,
  OwnerScope
> {
  /** Save or clear only if the expected revision still matches, including first use. */
  set(
    scope: OwnerScope,
    agentId: string,
    revision: string | null,
    voice: NamedVoice | null,
  ): Promise<void>;
}

export type ReadbackStore = Pick<
  ReadbackRepository,
  "list" | "getById" | "set"
>;
