import { KeycloakClientCredentials } from "@everything/security/client-credentials";
import { loadApplicationConfig } from "../../application/config/application-config.js";
import { createArtifactDatabase } from "../../persistence/factory/artifact-database.js";
import { HttpScopedClientReader } from "../adapter/http-scoped-client-reader.js";
import { KeycloakAppApiClients } from "../adapter/keycloak-app-api-clients.js";
import { UpgraderReleaseCommitment } from "../adapter/upgrader-release-commitment.js";
import {
  AppWriterGate,
  type AppWriters,
} from "../../backup/adapter/app-writer-gate.js";
import { AppApiActivation } from "../service/app-api-activation.js";

/** Where Artifact's app maintenance record lives when Settings backup is enabled. */
const appMaintenanceDirectory = "/backup-app-maintenance/private";

/** App writers for reading the maintenance record alone; nothing here pauses or resumes apps. */
const noWriters: AppWriters = {
  inventory: refuse,
  pause: refuse,
  resume: refuse,
  cleanReaders: refuse,
};

/** Refuse any use of the writers. */
async function refuse(): Promise<never> {
  throw new Error("This command never changes app workloads");
}

/** Whether a Settings backup or restore holds this installation's apps. */
async function maintenanceHeld(): Promise<boolean> {
  if (!process.env.BACKUP_DISK_CONTROL_TOKEN) return false;
  const gate = new AppWriterGate(appMaintenanceDirectory, noWriters);
  await gate.initialize();
  return gate.inMaintenance;
}

/**
 * Operator command, run in the artifact service's own container with its own settings. Both
 * subcommands refuse, reading and changing nothing else, while a Settings backup or restore holds the
 * apps.
 *
 * - `status` prints whether this installation adopted scoped app clients, how many bindings it has in
 *   each state, and what the checks for a new one answer. It changes nothing.
 * - `revert` returns the database to the previous release's layout, for rolling back to a release
 *   without scoped app clients after this one adopted them. It first checks every reason to refuse
 *   and refuses, changing nothing, while a change to an app's client is in flight, any app has an
 *   accepted scoped client or is being deleted, or Keycloak has scoped clients the bindings don't
 *   record. Otherwise the clients of pending and revoked bindings, never or no longer accepted, are
 *   deleted and the table dropped. Unless refused, it then keeps holding scoped clients, so that no
 *   app gets one and nothing adopts the table again, until it is ended with SIGTERM, SIGINT, or
 *   SIGHUP, or its container stops: run it, roll back, and let the rollback replace this container.
 *   Running it again is safe.
 *
 * It prints one JSON line of counts and states, never identifiers, tokens, or secrets.
 */
async function main(): Promise<void> {
  const operation = process.argv[2];
  if (
    process.argv.length !== 3 ||
    (operation !== "status" && operation !== "revert")
  )
    throw new Error("Usage: app-api-clients.js status|revert");
  if (await maintenanceHeld()) {
    process.stdout.write(JSON.stringify({ maintenance: true }) + "\n");
    process.exitCode = 2;
    return;
  }
  const config = loadApplicationConfig(process.env);
  const database = createArtifactDatabase(config);
  await database.initialize();
  try {
    const release = new UpgraderReleaseCommitment(config.appApi.upgrader);
    const everything = new HttpScopedClientReader(
      config.appApi.everythingSupportUrl,
    );
    const keycloak = new HttpScopedClientReader(config.appApi.backupSupportUrl);
    const clients = new KeycloakAppApiClients(
      new KeycloakClientCredentials({
        protocolUrl: config.appApi.protocolUrl,
        publicOrigin: config.publicOrigin,
        clientId: config.appApi.clientId,
        clientSecret: config.appApi.clientSecret,
      }),
      { adminUrl: config.appApi.adminUrl, audience: config.appApi.audience },
    );
    const activation = new AppApiActivation(
      database,
      release,
      everything,
      keycloak,
      clients,
    );
    if (operation === "revert") {
      const { outcome, fence } = await activation.revert(
        clients,
        maintenanceHeld,
      );
      process.stdout.write(
        JSON.stringify(fence ? { ...outcome, holding: true } : outcome) + "\n",
      );
      if (!fence) {
        process.exitCode = 2;
        return;
      }
      await new Promise<void>((resolve) => {
        for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
          process.once(signal, () => resolve());
      });
      await fence.release();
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
        appApiScope: await clients.requireAppApiScope().then(
          () => true,
          () => false,
        ),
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
