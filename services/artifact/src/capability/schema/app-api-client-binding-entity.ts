import { EntitySchema } from "typeorm";
import { baseColumns } from "@everything/persistence/schema";
import type { AppApiClientBinding } from "../model/app-api-client-binding.js";

/** Map app API client bindings to the `app_api_client_bindings` table; rows are removed with their app. */
export const AppApiClientBindingEntity = new EntitySchema<AppApiClientBinding>({
  name: "AppApiClientBinding",
  tableName: "app_api_client_bindings",
  columns: {
    ...baseColumns,
    ownerId: { name: "owner_id", type: "text" },
    artifactId: { name: "artifact_id", type: "uuid", unique: true },
    clientId: { name: "client_id", type: "text" },
    keycloakId: {
      name: "keycloak_id",
      type: "uuid",
      unique: true,
      nullable: true,
    },
    subject: { type: "text", unique: true, nullable: true },
    generation: { type: "integer" },
    state: { type: "text" },
  },
});
