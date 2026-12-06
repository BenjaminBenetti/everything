import {
  everythingAppAudience,
  everythingAppScope,
} from "@everything/artifact-contracts/everything-api";
import type { ProtocolMapperDefinition } from "./keycloak-protocol-mappers.js";

/**
 * The only mapper of the realm's app API client scope, which the installation creates (Keycloak's
 * `provision-app-client.sh --app-api-scope`): the API audience in access tokens, and nowhere else.
 */
export const appApiScopeMapper: ProtocolMapperDefinition = {
  name: `${everythingAppAudience} audience`,
  protocol: "openid-connect",
  protocolMapper: "oidc-audience-mapper",
  config: {
    "included.custom.audience": everythingAppAudience,
    "access.token.claim": "true",
    "id.token.claim": "false",
    "introspection.token.claim": "false",
  },
};

/**
 * A scoped client's default client scopes, and nothing optional: `basic` for the subject and times,
 * `service_account`, which Keycloak adds to every client with a service account, and the app API scope.
 */
export const scopedClientDefaultScopes: readonly string[] = [
  "basic",
  "service_account",
  everythingAppScope,
];
