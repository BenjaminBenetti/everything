import type { CoreV1Api, V1Secret } from "@kubernetes/client-node";
import { isNotFound } from "../../cluster/factory/kubernetes-client.js";
import { credentialValueLabel } from "../../credential/adapter/kubernetes-credential-secrets.js";
import { isAppApiKey } from "../../capability/model/app-api-key.js";
import type { NamedSecrets } from "../interface/named-secrets.js";
import {
  location,
  valueLabels,
  maxSecretBytes,
  type CurrentSecret,
  type Receipt,
  type SecretAddress,
  type SecretValue,
} from "../model/secret-address.js";

type SecretApi = Pick<
  CoreV1Api,
  | "readNamespacedSecret"
  | "createNamespacedSecret"
  | "deleteNamespacedSecret"
  | "replaceNamespacedSecret"
>;

/** Uses the artifact service's existing namespaced client and exact resource-version preconditions.
 * No operation lists Secrets. An unrelated Secret at an otherwise valid name is inaccessible. */
export class NamedKubernetesSecrets implements NamedSecrets {
  constructor(
    private readonly core: SecretApi,
    private readonly namespace: string,
  ) {}

  async read(address: SecretAddress): Promise<CurrentSecret | null> {
    const { name, key, labels } = location(address);
    let raw: V1Secret;
    try {
      raw = await this.core.readNamespacedSecret({
        namespace: this.namespace,
        name,
      });
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
    const m = raw.metadata;
    if (
      m?.name !== name ||
      m.namespace !== this.namespace ||
      !m.uid ||
      !m.resourceVersion ||
      m.deletionTimestamp ||
      m.ownerReferences?.length ||
      m.finalizers?.length ||
      raw.type !== "Opaque" ||
      (address.kind === "grant"
        ? raw.immutable !== true
        : raw.immutable === true) ||
      Object.entries(labels).some(([k, v]) => m.labels?.[k] !== v) ||
      !raw.data ||
      Object.keys(raw.data).join() !== key
    )
      throw new Error("Conflicting app-owned Secret.");
    const encoded = raw.data[key]!;
    if (encoded.length > 4 * Math.ceil(maxSecretBytes / 3))
      throw new Error("App credential exceeds backup limits.");
    const data = Buffer.from(encoded, "base64");
    const value = new TextDecoder("utf-8", { fatal: true }).decode(data);
    if (data.toString("base64") !== encoded)
      throw new Error("Invalid Secret encoding.");
    const valueId = m.labels?.[credentialValueLabel] ?? null;
    valueLabels({ value, valueId });
    if (address.kind === "webhook" && (!isAppApiKey(value) || valueId !== null))
      throw new Error("Invalid app webhook credential.");
    return { uid: m.uid, version: m.resourceVersion, value, valueId };
  }
  async replace(
    address: SecretAddress,
    previous: Receipt | null,
    next: SecretValue | null,
  ): Promise<void> {
    const { name, key, labels } = location(address);
    if (next) {
      Object.assign(labels, valueLabels(next));
      if (
        address.kind === "webhook" &&
        (!isAppApiKey(next.value) || next.valueId !== null)
      )
        throw new Error("Invalid webhook value.");
    }
    const current = await this.read(address);
    if (!current && !next) return;
    if (
      current &&
      next &&
      current.value === next.value &&
      current.valueId === next.valueId
    )
      return;
    if (
      current &&
      (!previous ||
        current.uid !== previous.uid ||
        current.version !== previous.version)
    )
      throw new Error("The app Secret changed after review.");
    const namespace = this.namespace;
    const body: V1Secret = {
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name, namespace, labels },
      type: "Opaque",
      ...(address.kind === "grant" ? { immutable: true } : {}),
      ...(next
        ? { data: { [key]: Buffer.from(next.value).toString("base64") } }
        : {}),
    };
    if (current && next && address.kind === "webhook") {
      body.metadata!.resourceVersion = current.version;
      body.metadata!.uid = current.uid;
      await this.core.replaceNamespacedSecret({ name, namespace, body });
      return;
    }
    if (current)
      await this.core.deleteNamespacedSecret({
        name,
        namespace,
        body: {
          preconditions: { uid: current.uid, resourceVersion: current.version },
        },
      });
    // A restart after deleting an immutable version resumes with a create. Never overwrite a name
    // reacquired by a different UID or a different owner.
    if (next) await this.core.createNamespacedSecret({ namespace, body });
  }
}
