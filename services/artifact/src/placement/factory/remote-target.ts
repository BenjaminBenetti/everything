import { Agent, Pool } from "undici";
import { verifyServing } from "../adapter/remote-serving.js";
import { AuthorizationV1Api, KubeConfig } from "@kubernetes/client-node";
import { kubernetesClients } from "../../cluster/factory/kubernetes-client.js";
import { artifactResourceName } from "../../cluster/model/cluster-names.js";
import { KubernetesWorkloads } from "../../deployment/adapter/kubernetes-workloads.js";
import { KubernetesCapabilitySecrets } from "../../capability/adapter/kubernetes-capability-secrets.js";
import { KubernetesCredentialSecrets } from "../../credential/adapter/kubernetes-credential-secrets.js";
import { BuildkitJobRunner } from "../../image/adapter/buildkit-job-runner.js";
import type { ContentStore } from "../../content/interface/content-store.js";
import type { AppTarget } from "../interface/app-target.js";
import type { RemoteProfile } from "../config/remote-profile.js";
import { RemoteRegistry } from "../adapter/remote-registry.js";
import { RemoteDatabases } from "../adapter/remote-databases.js";
import { RemotePrerequisites } from "../adapter/remote-prerequisites.js";
import { DeploymentTargetError } from "../error/placement-errors.js";

/** Fixed HTTPS endpoint, pinned CA and scoped account. Never consult the process kubeconfig. */
class RemoteKubernetes extends KubeConfig {
  private readonly transport: Agent;
  constructor(private readonly profile: RemoteProfile) {
    super();
    this.transport = new Agent({
      factory: (origin) => {
        if (origin !== profile.server)
          throw new DeploymentTargetError(
            "Remote Kubernetes redirected outside the configured cluster.",
          );
        return new Pool(origin, {
          connect: { ca: profile.ca, rejectUnauthorized: true },
          connections: 4,
        });
      },
    });
  }

  close() {
    return this.transport.close();
  }

  override async applySecurityAuthentication(
    request: Parameters<KubeConfig["applySecurityAuthentication"]>[0],
  ) {
    if (new URL(request.getUrl()).origin !== this.getCurrentCluster()?.server)
      throw new DeploymentTargetError(
        "Remote Kubernetes request has an unexpected destination.",
      );
    request.setSignal(AbortSignal.timeout(15_000));
    request.setHeaderParam("Authorization", "Bearer " + this.profile.token);
    request.setDispatcher(this.transport);
  }
}

/** Construct remote adapters without making a connection until an operation needs that target. */
export function remoteTarget(
  p: RemoteProfile,
  content: ContentStore,
  buildkitImage: string,
): AppTarget & { close(): Promise<void> } {
  const config = new RemoteKubernetes(p);
  config.loadFromOptions({
    clusters: [
      {
        name: "remote",
        server: p.server,
        caData: Buffer.from(p.ca).toString("base64"),
        skipTLSVerify: false,
      },
    ],
    users: [{ name: "artifact" }],
    contexts: [{ name: "remote", cluster: "remote", user: "artifact" }],
    currentContext: "remote",
  });
  const clients = kubernetesClients(config);
  const check = new RemotePrerequisites(
    p,
    clients.core,
    config.makeApiClient(AuthorizationV1Api),
  );
  const registry = new RemoteRegistry(p.registry, content, p.architecture);
  const databases = new RemoteDatabases(p.database);
  const host = new URL(p.registry.origin).host;
  return {
    id: p.markerUid,
    staticOrigin: `https://static.${p.servingSuffix}`,
    label: p.label,
    content: registry,
    registry,
    verifyIdentity: async () => {
      await check.marker();
    },
    verify: async () => {
      await check.verify();
      await verifyServing(p, "/ready");
    },
    validateSettings: async (settings) => {
      const marker = await check.marker();
      if (
        settings.capabilities.includes("everything-api") &&
        (!p.api ||
          marker.apiUrl !== p.api.apiUrl ||
          marker.tokenUrl !== p.api.tokenUrl)
      )
        throw new DeploymentTargetError(
          "Configure and verify the private app API and token routes before deploying this capability.",
        );
      if (settings.capabilities.includes("everything-api")) {
        await verifyServing(p, "/api-ready");
        await verifyServing(p, "/token-ready");
      }
      if (settings.database) {
        if (!p.database || marker.database !== p.database.podHost)
          throw new DeploymentTargetError(
            "Configure and verify the remote app-data database before deploying this app.",
          );
        await verifyServing(p, "/database-ready");
        await databases.verify();
      }
      if (
        settings.diskGi &&
        (!p.storageClass || marker.storageClass !== p.storageClass)
      )
        throw new DeploymentTargetError(
          "Configure and verify the remote storage class before deploying a disk.",
        );
    },
    pushHost: host,
    pullHost: host,
    sourceUrl: "",
    runner: new BuildkitJobRunner(clients, {
      architecture: p.architecture,
      namespace: p.buildNamespace,
      image: buildkitImage,
      pushSecret: "registry-push",
      reportDigest: true,
    }),
    workloads: new KubernetesWorkloads(clients, {
      architecture: p.architecture,
      namespace: p.namespace,
      pullSecret: "registry-pull",
      storageClassName: p.storageClass,
    }),
    credentials: new KubernetesCredentialSecrets(clients, p.namespace),
    capabilitySecrets: new KubernetesCapabilitySecrets(clients, p.namespace),
    databases,
    apiEndpoints: p.api ?? { apiUrl: "", tokenUrl: "" },
    upstream: (id) => `https://${artifactResourceName(id)}.${p.servingSuffix}`,
    close: async () => {
      await databases.close();
      await config.close();
    },
  };
}
