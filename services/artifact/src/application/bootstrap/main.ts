import { AppWriterGate } from "../../backup/adapter/app-writer-gate.js";
import { DiskControl } from "../../backup/adapter/disk-control.js";
import { KubernetesAppWriters } from "../../backup/adapter/kubernetes-app-writers.js";
import type { DiskEndpoint } from "../../backup/controller/disk-controller.js";
import { SessionCipher } from "@everything/security/session-cipher";
import { NamedKubernetesSecrets } from "../../backup/adapter/named-kubernetes-secrets.js";
import type { FastifyInstance } from "fastify";
import { createKeycloakTokenVerifier } from "@everything/security/keycloak";
import { KeycloakClientCredentials } from "@everything/security/client-credentials";
import { KeycloakAppApiClients } from "../../capability/adapter/keycloak-app-api-clients.js";
import { HttpScopedClientReader } from "../../capability/adapter/http-scoped-client-reader.js";
import { UpgraderReleaseCommitment } from "../../capability/adapter/upgrader-release-commitment.js";
import { onlyClient } from "../../capability/handler/resolver-caller.js";
import { PostgresAppApiClientBindingRepository } from "../../capability/repository/postgres-app-api-client-binding-repository.js";
import { PostgresAppClientResolutions } from "../../capability/repository/postgres-app-client-resolutions.js";
import { AppApiActivation } from "../../capability/service/app-api-activation.js";
import { KubernetesCapabilitySecrets } from "../../capability/adapter/kubernetes-capability-secrets.js";
import { PostgresAppApiKeyRepository } from "../../capability/repository/postgres-app-api-key-repository.js";
import { ApiKeyCapability } from "../../capability/service/api-key-capability.js";
import { AppApiKeys } from "../../capability/service/app-api-keys.js";
import { ProvisionedArtifactCapabilities } from "../../capability/service/artifact-capabilities.js";
import { EverythingApiCapability } from "../../capability/service/everything-api-capability.js";
import { ScopedClientFence } from "../../capability/service/scoped-client-fence.js";
import { HashedAppApiKeyStore } from "../../capability/service/hashed-app-api-key-store.js";
import { ArtifactEntity } from "../../artifact/schema/artifact-entity.js";
import { PostgresArtifactRepository } from "../../artifact/repository/postgres-artifact-repository.js";
import { ArtifactLock } from "../../artifact/service/artifact-lock.js";
import { ArtifactLookup } from "../../artifact/service/artifact-lookup.js";
import { ArtifactService } from "../../artifact/service/artifact-service.js";
import { BuildkitJobRunner } from "../../image/adapter/buildkit-job-runner.js";
import { DistributionRegistry } from "../../image/adapter/distribution-registry.js";
import { PostgresBuildRepository } from "../../image/repository/postgres-build-repository.js";
import { BuildService } from "../../image/service/build-service.js";
import { createKubernetesClients } from "../../cluster/factory/kubernetes-client.js";
import { FileContentStore } from "../../content/service/file-content-store.js";
import { PostgresArtifactDatabases } from "../../database/adapter/postgres-artifact-databases.js";
import { createArtifactDataDatabase } from "../../database/factory/artifact-data-database.js";
import { KubernetesWorkloads } from "../../deployment/adapter/kubernetes-workloads.js";
import { PostgresDeploymentRepository } from "../../deployment/repository/postgres-deployment-repository.js";
import { DeploymentService } from "../../deployment/service/deployment-service.js";
import { PostgresAppRetirement } from "../../deployment/repository/postgres-app-retirement.js";
import { PostgresReleaseStore } from "../../deployment/repository/postgres-release-store.js";
import { WorkloadReconciler } from "../../deployment/service/workload-reconciler.js";
import { createArtifactDatabase } from "../../persistence/factory/artifact-database.js";
import { PostgresRevisionRepository } from "../../revision/repository/postgres-revision-repository.js";
import { RevisionService } from "../../revision/service/revision-service.js";
import { AppSocketProxy } from "../../viewing/adapter/app-socket-proxy.js";
import { ArtifactProxy } from "../../viewing/adapter/artifact-proxy.js";
import { ProvisionedClientSecrets } from "../../viewing/adapter/provisioned-client-secrets.js";
import { AppResponseGuard } from "../../viewing/service/app-response-guard.js";
import { ViewCookie } from "../../viewing/handler/view-cookie.js";
import { ViewPassCredentials } from "../../viewing/handler/view-pass-credentials.js";
import {
  PostgresViewGrantRepository,
  PostgresViewPassRepository,
  PostgresViewSessionRepository,
} from "../../viewing/repository/postgres-view-repositories.js";
import { StaticSite } from "../../viewing/service/static-site.js";
import { ViewAccess } from "../../viewing/service/view-access.js";
import { ViewPasses } from "../../viewing/service/view-passes.js";
import { loadApplicationConfig } from "../config/application-config.js";
import { createInternalApplication } from "../factory/internal-application.js";
import {
  createPublicApplication,
  createPublicAppsApplication,
} from "../factory/public-application.js";
import { PeriodicTask } from "../service/periodic-task.js";

import { ArtifactLifecycleService } from "../../artifact/service/artifact-lifecycle-service.js";
import { KubernetesCredentialSecrets } from "../../credential/adapter/kubernetes-credential-secrets.js";
import { PostgresCredentialGrantRepository } from "../../credential/repository/postgres-credential-grant-repository.js";
import { AppCredentials } from "../../credential/service/app-credentials.js";
import { CredentialDistribution } from "../../credential/service/credential-distribution.js";

import { ArtifactVisibilityService } from "../../artifact/service/artifact-visibility-service.js";
import { ThreadResetPermission } from "../../artifact/service/thread-reset-permission.js";

/** Assemble concrete adapters once at the process boundary and own their lifecycle. */
async function main(): Promise<void> {
  process.umask(0o077);
  const config = loadApplicationConfig(process.env);
  const database = createArtifactDatabase(config);
  await database.initialize();
  await database.runMigrations();
  const dataDatabase = createArtifactDataDatabase(
    config,
    config.artifactData.database,
  );
  await dataDatabase.initialize();
  const clients = createKubernetesClients();
  const capabilitySecrets = new KubernetesCapabilitySecrets(
    clients,
    config.cluster.artifactNamespace,
  );

  const artifactRepository = new PostgresArtifactRepository(database);
  const revisionRepository = new PostgresRevisionRepository(database);
  const buildRepository = new PostgresBuildRepository(database);
  const deploymentRepository = new PostgresDeploymentRepository(database);
  const lock = new ArtifactLock();
  const lookup = new ArtifactLookup(artifactRepository);
  const credentialGrants = new PostgresCredentialGrantRepository(database);
  const credentialSecrets = new KubernetesCredentialSecrets(
    clients,
    config.cluster.artifactNamespace,
  );
  const apiKeyStore = new HashedAppApiKeyStore(
    new PostgresAppApiKeyRepository(database),
    capabilitySecrets,
  );
  const apiKeys = new AppApiKeys(
    artifactRepository,
    deploymentRepository,
    lookup,
    apiKeyStore,
  );
  const content = new FileContentStore(config.contentDirectory);
  const orchestrator = new KubernetesWorkloads(clients, {
    namespace: config.cluster.artifactNamespace,
    pullSecret: config.registry.pullSecret,
    storageClassName: config.cluster.storageClassName,
  });
  const appApiClients = new KeycloakAppApiClients(
    new KeycloakClientCredentials({
      protocolUrl: config.appApi.protocolUrl,
      publicOrigin: config.publicOrigin,
      clientId: config.appApi.clientId,
      clientSecret: config.appApi.clientSecret,
    }),
    {
      adminUrl: config.appApi.adminUrl,
      audience: config.appApi.audience,
    },
  );
  const releaseCommitment = new UpgraderReleaseCommitment(
    config.appApi.upgrader,
  );
  const appApiActivation = new AppApiActivation(
    database,
    releaseCommitment,
    new HttpScopedClientReader(config.appApi.everythingSupportUrl),
    new HttpScopedClientReader(config.appApi.backupSupportUrl),
    appApiClients,
  );
  const everythingApi = new EverythingApiCapability(
    appApiClients,
    new PostgresAppApiClientBindingRepository(database),
    appApiActivation,
    {
      apiUrl: config.appApi.apiUrl,
      tokenUrl: `${config.appApi.protocolUrl}/token`,
    },
    new ScopedClientFence(database),
  );
  const reconciler = new WorkloadReconciler(
    artifactRepository,
    deploymentRepository,
    orchestrator,
    new PostgresArtifactDatabases(dataDatabase, config.artifactData),
    config.registry.pullHost,
    new ProvisionedArtifactCapabilities(
      [everythingApi, new ApiKeyCapability(apiKeyStore)],
      capabilitySecrets,
    ),
    lock,
    credentialGrants,
    credentialSecrets,
  );
  const credentials = new AppCredentials(
    credentialGrants,
    credentialSecrets,
    orchestrator,
    artifactRepository,
    deploymentRepository,
    reconciler,
    lookup,
    lock,
  );
  const builds = new BuildService(
    buildRepository,
    deploymentRepository,
    content,
    new BuildkitJobRunner(clients, {
      namespace: config.cluster.buildNamespace,
      image: config.buildkitImage,
      pushSecret: config.registry.pushSecret,
    }),
    new DistributionRegistry(config.registry),
    lookup,
    lock,
    { sourceUrl: config.buildSourceUrl, pushHost: config.registry.pushHost },
  );
  const access = new ViewAccess(
    artifactRepository,
    new PostgresViewGrantRepository(database),
    new PostgresViewSessionRepository(database),
    config.artifactOrigin,
  );
  const passes = new ViewPasses(
    lookup,
    new PostgresViewPassRepository(database),
  );
  const artifacts = new ArtifactService(
    artifactRepository,
    revisionRepository,
    buildRepository,
    deploymentRepository,
    orchestrator,
    {
      builds,
      workloads: reconciler,
      retirement: new PostgresAppRetirement(database),
    },
    lookup,
    lock,
    { artifact: config.artifactOrigin, publicApps: config.publicAppsOrigin },
    credentials,
  );

  const credentialKey = process.env.BACKUP_CREDENTIAL_KEY,
    credentialToken = process.env.BACKUP_CREDENTIAL_TOKEN;
  if (
    Boolean(credentialKey) !== Boolean(credentialToken) ||
    (credentialKey && !/^[0-9a-f]{64}$/.test(credentialKey))
  )
    throw new Error("Invalid backup credential configuration.");
  let disk: DiskEndpoint | undefined;
  const diskToken = process.env.BACKUP_DISK_CONTROL_TOKEN,
    image = process.env.BACKUP_DISK_IMAGE;
  if (diskToken && image) {
    const rows = () =>
      database.query(
        "SELECT id,owner_id,running,disk_gi,live_deployment FROM public.artifacts WHERE kind='dynamic' ORDER BY id LIMIT 4097",
      );
    const writers = new KubernetesAppWriters(
      clients,
      config.cluster.artifactNamespace,
      config.cluster.buildNamespace,
      async () => new Set((await rows()).map((a: { id: string }) => a.id)),
      (prior) => reconciler.resume(prior),
      async (id) => disk!.disks.cleanReaders(id),
    );
    const fence = new AppWriterGate("/backup-app-maintenance/private", writers);
    await fence.initialize();
    disk = {
      token: diskToken,
      writers: fence,
      disks: new DiskControl(
        clients,
        {
          namespace: config.cluster.artifactNamespace,
          storageClassName: config.cluster.storageClassName,
          image,
          token: diskToken,
        },
        rows,
        (id) => fence.held(id),
      ),
    };
  } else if (diskToken || image)
    throw new Error("Incomplete app disk backup configuration.");
  const internal = await createInternalApplication({
    ...(disk ? { backupDisks: disk } : {}),
    ...(credentialToken
      ? {
          backupAdoption: {
            token: credentialToken,
            release: releaseCommitment,
          },
        }
      : {}),
    appClients: {
      verifier: createKeycloakTokenVerifier({
        jwksUrl: config.jwksUrl,
        issuer: config.issuer,
        audience: config.audience,
        resolveIdentity: onlyClient(config.appApi.everythingClientId),
      }),
      resolutions: new PostgresAppClientResolutions(database, config.issuer),
    },
    ...(credentialKey && credentialToken
      ? {
          backupCredentials: {
            store: new NamedKubernetesSecrets(
              clients.core,
              config.cluster.artifactNamespace,
            ),
            token: credentialToken,
            cipher: new SessionCipher(
              Buffer.from(credentialKey, "hex").toString("base64"),
            ),
          },
        }
      : {}),
    verifier: createKeycloakTokenVerifier({
      jwksUrl: config.jwksUrl,
      issuer: config.issuer,
      audience: config.audience,
    }),
    artifacts,
    lifecycle: new ArtifactLifecycleService(
      artifactRepository,
      lookup,
      lock,
      reconciler,
    ),
    visibility: new ArtifactVisibilityService(artifactRepository, lookup, lock),
    threadReset: new ThreadResetPermission(
      artifactRepository,
      deploymentRepository,
      everythingApi,
      orchestrator,
      lock,
    ),
    revisions: new RevisionService(
      artifactRepository,
      revisionRepository,
      content,
      lookup,
      lock,
    ),
    builds,
    deployments: new DeploymentService(
      deploymentRepository,
      buildRepository,
      reconciler,
      orchestrator,
      lookup,
      lock,
      new PostgresReleaseStore(database),
      credentials,
    ),
    credentials,
    distribution: new CredentialDistribution(
      credentialGrants,
      credentialSecrets,
      artifactRepository,
      orchestrator,
      reconciler,
      lock,
    ),
    content,
    access,
    passes,
    apiKeys,
    /** Check the durable backing store before advertising readiness. */
    readiness: async () => {
      if (!disk?.writers.inMaintenance)
        await database.getRepository(ArtifactEntity).exists();
    },
  });
  const cookie = new ViewCookie(config.artifactOrigin);
  const passCredentials = new ViewPassCredentials();
  const site = new StaticSite(revisionRepository);
  // One proxy forwards to app pods for both hosts; it withholds the artifact host's cookies and passes.
  const privateCookies = [...cookie.privateCookies, passCredentials.cookieName];
  const responseSecrets = new ProvisionedClientSecrets(
    deploymentRepository,
    capabilitySecrets,
  );
  const proxy = new ArtifactProxy(
    config.cluster.artifactNamespace,
    privateCookies,
    responseSecrets,
    new AppResponseGuard(),
    new AppSocketProxy(
      config.cluster.artifactNamespace,
      privateCookies,
      responseSecrets,
    ),
  );
  // Each host serves only its own hostnames, which share no cookie host with the other's.
  const host = await createPublicApplication(
    {
      access,
      cookie,
      passes,
      passCredentials,
      apiKeys,
      artifacts: artifactRepository,
      site,
      content,
      proxy,
      artifactOrigin: config.artifactOrigin,
      publicOrigin: config.publicOrigin,
      publicAppsOrigin: config.publicAppsOrigin,
    },
    config.viewerHostnames.artifact,
    disk?.writers,
  );
  // Public apps are served on their own origin, with no sign-in, pass, or API key, so a public app's
  // pages run under a browser trust boundary separate from the artifact host's private apps.
  const publicApps = await createPublicAppsApplication(
    {
      artifacts: artifactRepository,
      site,
      content,
      proxy,
      publicOrigin: config.publicOrigin,
    },
    config.viewerHostnames.publicApps,
    disk?.writers,
  );

  const gated = (work: () => Promise<void>) => () =>
    disk ? disk.writers.periodic(work) : work();
  const tasks = [
    new PeriodicTask(
      "Build monitoring",
      3000,
      gated(() => builds.monitor()),
    ),
    new PeriodicTask(
      "Workload reconciliation",
      5 * 60 * 1000,
      gated(() => reconciler.reconcileAll()),
    ),
    new PeriodicTask(
      "View credential cleanup",
      60 * 60 * 1000,
      gated(async () => {
        await access.purge();
        await passes.purge();
      }),
    ),
  ];
  internal.addHook("onClose", async () => {
    await Promise.all(tasks.map((task) => task.stop()));
    await publicApps.close();
    await host.close();
    await dataDatabase.destroy();
    await database.destroy();
  });
  closeOnTermination(internal);
  await internal.listen({ host: "0.0.0.0", port: config.internalPort });
  await host.listen({ host: "0.0.0.0", port: config.port });
  await publicApps.listen({ host: "0.0.0.0", port: config.publicAppsPort });
  for (const task of tasks) task.start();
}

/** Drain requests and background work before Kubernetes terminates the pod. */
function closeOnTermination(app: FastifyInstance): void {
  /** Close the application, then exit with an outcome Kubernetes can report. */
  async function shutdown(): Promise<void> {
    try {
      await app.close();
      process.exit(0);
    } catch {
      console.error("Graceful shutdown failed.");
      process.exit(1);
    }
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

/** Log the failure's type and location only; messages may contain configuration values. */
function reportStartupFailure(error: unknown): never {
  const failure = error as { name?: string; code?: string; stack?: string };
  console.error("The artifact service could not start", {
    name: failure.name,
    code: failure.code,
    stack: failure.stack?.split("\n").slice(1).join("\n"),
  });
  process.exit(1);
}

main().catch(reportStartupFailure);
