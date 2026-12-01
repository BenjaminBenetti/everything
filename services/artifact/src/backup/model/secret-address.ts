import {
  artifactLabels,
  artifactResourceName,
  credentialSecretName,
  managerName,
} from "../../cluster/model/cluster-names.js";
import {
  credentialSecretKey,
  credentialValueLabel,
} from "../../credential/adapter/kubernetes-credential-secrets.js";
import { appApiKeyVariable } from "@everything/artifact-contracts/api-key";

export const backupUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const maxSecretCount = 4096;
export const maxSecretBytes = 256 * 1024;
export const maxSecretStoreBytes = 64 * 1024 * 1024;

export interface HookAddress {
  kind: "webhook";
  app: string;
}
export interface GrantAddress {
  kind: "grant";
  app: string;
  credential: string;
  version: number;
}
export type SecretAddress = HookAddress | GrantAddress;
export interface SecretBinding {
  address: SecretAddress;
  owner: string;
  hash?: string;
  valueId?: string | null;
}
export interface SecretValue {
  value: string;
  valueId: string | null;
}
export interface Receipt {
  uid: string;
  version: string;
}
export interface CurrentSecret extends Receipt, SecretValue {}

/** Derive every allowed name, payload key and mandatory ownership label from typed catalog IDs.
 * Kubernetes object names, namespaces, manifest fields and commands are never accepted as input. */
export function location(a: SecretAddress) {
  if (!a || !backupUuid.test(a.app)) throw new Error("Invalid backup app.");
  const labels: Record<string, string> = {
    [artifactLabels.managedBy]: managerName,
    [artifactLabels.artifactId]: a.app,
  };
  if (a.kind === "webhook")
    return {
      name: artifactResourceName(a.app) + "-api-key",
      key: appApiKeyVariable,
      labels,
    };
  if (
    a.kind !== "grant" ||
    !backupUuid.test(a.credential) ||
    !Number.isSafeInteger(a.version) ||
    a.version < 1 ||
    a.version > 2147483647
  )
    throw new Error("Invalid credential binding.");
  labels[artifactLabels.credentialId] = a.credential;
  labels[artifactLabels.credentialVersion] = String(a.version);
  return {
    name: credentialSecretName(a.app, a.credential, a.version),
    key: credentialSecretKey,
    labels,
  };
}
export function valueLabels(v: SecretValue) {
  if (
    typeof v.value !== "string" ||
    Buffer.byteLength(v.value) > maxSecretBytes ||
    (v.valueId !== null && !backupUuid.test(v.valueId))
  )
    throw new Error("Unsupported app credential value.");
  return v.valueId === null ? {} : { [credentialValueLabel]: v.valueId };
}
