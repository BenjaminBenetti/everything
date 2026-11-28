import type { V1PersistentVolumeClaim } from "@kubernetes/client-node";
import {
  artifactLabels,
  diskClaimName,
  managerName,
} from "../../cluster/model/cluster-names.js";
import { backupUuid } from "./secret-address.js";
export const generationAnnotation = "everything.dev/active-disk-generation";
export const retiredDisk = "everything.dev/retired-disk-transaction";
export const diskTransaction = "everything.dev/backup-disk-transaction";
export const diskManager = "everything-backup-disk";
export const txPattern = /^[a-f0-9]{32}$/;

export function shadowName(app: string, id: string) {
  if (!backupUuid.test(app) || !txPattern.test(id))
    throw new Error("Invalid local disk reference.");
  return diskClaimName(app) + "-" + id;
}
/** The legacy claim remains the local anchor. The archive cannot select a PVC or volume name. */
export function activeDisk(app: string, canonical: V1PersistentVolumeClaim) {
  const m = canonical.metadata;
  if (
    m?.name !== diskClaimName(app) ||
    m.labels?.[artifactLabels.artifactId] !== app ||
    m.labels?.[artifactLabels.managedBy] !== managerName ||
    m.deletionTimestamp
  )
    throw new Error("App disk ownership needs review.");
  const generation = m.annotations?.[generationAnnotation];
  return generation ? shadowName(app, generation) : diskClaimName(app);
}
