import { KeycloakClientCredentials } from "@everything/security/client-credentials";
import { loadApplicationConfig } from "../../application/config/application-config.js";
import { createArtifactDatabase } from "../../persistence/factory/artifact-database.js";
import { HttpScopedClientReader } from "../adapter/http-scoped-client-reader.js";
import { KeycloakAppApiClients } from "../adapter/keycloak-app-api-clients.js";
import { UpgraderReleaseCommitment } from "../adapter/upgrader-release-commitment.js";
import { AppApiActivation } from "../service/app-api-activation.js";

/**
 * Operator command, run in the artifact service's own container with its own settings:
 *
 * - `status` prints whether this installation adopted scoped app clients, how many bindings it has in
 *   each state, and what the checks for a new one answer. It changes nothing.
 * - `revert` returns the database to the previous release's layout, for rolling back to a release
 *   without scoped app clients after this one adopted them. It refuses, changing nothing, while any app
 *   has an accepted scoped client or is being deleted, or Keycloak has scoped clients it doesn't record;
 *   clients that were never or are no longer accepted are deleted first. Running it again is safe.
 *
 * It prints one JSON line of counts and states, never identifiers, tokens, or secrets.
 */
async function main(): Promise<void> {
  const operation = process.argv[2];
  if (operation !== "status" && operation !== "revert")
    throw new Error("Usage: app-api-clients.js status|revert");
  const config = loadApplicationConfig(process.env);
  const database = createArtifactDatabase(config);
  await database.initialize();
  try {
    const release = new UpgraderReleaseCommitment(config.appApi.upgrader);
    const everything = new HttpScopedClientReader(
      config.appApi.everythingSupportUrl,
    );
    const keycloak = new HttpScopedClientReader(config.appApi.backupSupportUrl);
    const activation = new AppApiActivation(
      database,
      release,
      everything,
      keycloak,
    );
    const clients = new KeycloakAppApiClients(
      new KeycloakClientCredentials({
        protocolUrl: config.appApi.protocolUrl,
        publicOrigin: config.publicOrigin,
        clientId: config.appApi.clientId,
        clientSecret: config.appApi.clientSecret,
      }),
      { adminUrl: config.appApi.adminUrl, audience: config.appApi.audience },
    );
    if (operation === "revert") {
      const outcome = await activation.revert(clients);
      process.stdout.write(JSON.stringify(outcome) + "\n");
      if (outcome.state === "refused") process.exitCode = 2;
      return;
    }
    const activated = await activation.activated();
    const states = activated
      ? Object.fromEntries(
          (
            (await database.query(
              "SELECT state, count(*)::int AS count FROM public.app_api_client_bindings GROUP BY state ORDER BY state",
            )) as { state: string; count: number }[]
          ).map((row) => [row.state, row.count]),
        )
      : {};
    process.stdout.write(
      JSON.stringify({
        activated,
        bindings: states,
        releaseCommitted: await release.committed(),
        everythingSupports: await everything.supports(),
        backupProviderSupports: await keycloak.supports(),
      }) + "\n",
    );
  } finally {
    await database.destroy();
  }
}

main().catch((error: unknown) => {
  // Only the error's class and message, which never carry tokens, secrets, or provider bodies.
  process.stderr.write(
    `${(error as Error).name}: ${(error as Error).message}\n`,
  );
  process.exit(1);
});
