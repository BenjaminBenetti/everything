import { EntitySchema } from "typeorm";

/** One installation setting. Absence is the original local configuration. */
export const SelectionEntity = new EntitySchema<{
  id: string;
  targetId: string;
}>({
  name: "AppDeploymentSelection",
  tableName: "app_deployment_selection",
  columns: {
    id: { type: "text", primary: true },
    targetId: { type: "text", name: "target_id" },
  },
});
