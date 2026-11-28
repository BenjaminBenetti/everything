import { RemoteRegistryReader } from "./remote-registry.js";
import type { AuthorizationV1Api, CoreV1Api } from "@kubernetes/client-node";
import type { RemoteProfile } from "../config/remote-profile.js";
import { DeploymentTargetError } from "../error/placement-errors.js";

/** Check the destination independently of its DNS or display name and test its scoped permissions. */
export class RemotePrerequisites {
  constructor(
    private readonly profile: RemoteProfile,
    private readonly core: CoreV1Api,
    private readonly access: AuthorizationV1Api,
  ) {}

  async marker() {
    const p = this.profile;
    try {
      const marker = await this.core.readNamespacedConfigMap({
        namespace: p.namespace,
        name: "app-deployment-target",
      });
      if (
        marker.metadata?.uid !== p.markerUid ||
        marker.immutable !== true ||
        marker.data?.registry !== p.registry.origin ||
        marker.data.buildNamespace !== p.buildNamespace ||
        marker.data.registryNamespace !== p.registryNamespace ||
        (marker.data.database ?? "") !== (p.database?.podHost ?? "") ||
        marker.data.servingSuffix !== p.servingSuffix ||
        marker.data.architecture !== p.architecture ||
        marker.data.imageVolumes !== "ready"
      )
        throw new DeploymentTargetError(
          "The remote identity, registry, build namespace or serving configuration does not match the installed target.",
        );
      return marker.data;
    } catch (error) {
      throw diagnostic(error);
    }
  }

  async verify() {
    await this.marker();
    const p = this.profile;
    const rules = [
      [p.namespace, "apps", "deployments", "patch create delete"],
      [p.namespace, "apps", "statefulsets", "patch create delete"],
      [p.namespace, "", "services", "patch create delete"],
      [p.namespace, "", "persistentvolumeclaims", "create delete"],
      [p.namespace, "", "secrets", "get list patch create delete"],
      [p.namespace, "", "pods", "list"],
      [p.namespace, "", "pods/log", "get"],
      [p.buildNamespace, "batch", "jobs", "get create delete"],
      [p.buildNamespace, "", "pods", "list"],
      [p.buildNamespace, "", "pods/log", "get"],
    ] as const;
    try {
      for (const [namespace, group, path, verbs] of rules) {
        const [resource, subresource] = path.split("/");
        for (const verb of verbs.split(" ")) {
          const review = await this.access.createSelfSubjectAccessReview({
            body: {
              apiVersion: "authorization.k8s.io/v1",
              kind: "SelfSubjectAccessReview",
              spec: {
                resourceAttributes: {
                  namespace,
                  group,
                  resource: resource!,
                  ...(subresource ? { subresource } : {}),
                  verb,
                },
              },
            },
          });
          if (!review.status?.allowed)
            throw new DeploymentTargetError(
              `Grant ${verb} on ${path} in the remote namespace ${namespace}.`,
            );
        }
      }
      const admin = await this.access.createSelfSubjectAccessReview({
        body: {
          apiVersion: "authorization.k8s.io/v1",
          kind: "SelfSubjectAccessReview",
          spec: {
            resourceAttributes: {
              group: "rbac.authorization.k8s.io",
              resource: "clusterrolebindings",
              verb: "create",
            },
          },
        },
      });
      if (admin.status?.allowed)
        throw new DeploymentTargetError(
          "Use a namespace-scoped service account for app deployments.",
        );
      const registry = { namespace: p.registryNamespace, name: "app-registry" };
      const service = await this.core.readNamespacedService(registry);
      const endpoints = await this.core.readNamespacedEndpoints(registry);
      const readyPods = new Set(
        (endpoints.subsets ?? []).flatMap((set) =>
          (set.addresses ?? []).flatMap((address) => {
            const ref = address.targetRef;
            return ref?.kind === "Pod" &&
              ref.namespace === registry.namespace &&
              ref.uid
              ? [ref.uid]
              : [];
          }),
        ),
      );
      if (
        service.spec?.type === "ExternalName" ||
        !service.spec?.selector?.app ||
        service.metadata?.annotations?.["everything.dev/registry-origin"] !==
          p.registry.origin ||
        !readyPods.size
      )
        throw new DeploymentTargetError(
          "Connect the remote registry address to the app-registry Service and its ready pods.",
        );
      await new RemoteRegistryReader(p.registry).verifyInstallation(
        readyPods,
        true,
      );
      for (const [namespace, name] of [
        [p.namespace, "registry-pull"],
        [p.buildNamespace, "registry-push"],
      ] as const) {
        const secret = await this.core.readNamespacedSecret({
          name,
          namespace,
        });
        const data = secret.data?.[".dockerconfigjson"];
        const auth =
          data &&
          JSON.parse(Buffer.from(data, "base64").toString()).auths?.[
            new URL(p.registry.origin).host
          ]?.auth;
        if (
          secret.type !== "kubernetes.io/dockerconfigjson" ||
          typeof auth !== "string"
        )
          throw new DeploymentTargetError(
            `Install the remote registry credential ${name} in ${namespace}.`,
          );
        const account = Buffer.from(auth, "base64").toString();
        const separator = account.indexOf(":");
        if (separator < 1)
          throw new DeploymentTargetError(
            `Replace the remote registry credential ${name}.`,
          );
        await new RemoteRegistryReader({
          ...p.registry,
          username: account.slice(0, separator),
          password: account.slice(separator + 1),
        }).verifyInstallation(readyPods, name === "registry-push");
      }
    } catch (error) {
      throw diagnostic(error);
    }
  }
}

function diagnostic(error: unknown): DeploymentTargetError {
  if (error instanceof DeploymentTargetError) return error;
  const code = (error as { code?: number })?.code;
  return new DeploymentTargetError(
    code === 401
      ? "Rotate the remote Kubernetes credential."
      : code === 403
        ? "Check the remote service account’s namespace permissions."
        : code === 404
          ? "Install the remote target marker, namespaces and registry credentials."
          : "Check the remote Kubernetes address, TLS certificate and private network connection.",
  );
}
