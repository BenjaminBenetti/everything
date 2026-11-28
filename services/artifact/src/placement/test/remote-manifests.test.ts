import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";
import type {
  V1ConfigMap,
  V1Deployment,
  V1NetworkPolicyPeer,
  V1Role,
  V1RoleBinding,
  V1Service,
  V1StatefulSet,
} from "@kubernetes/client-node";

const deployment = fileURLToPath(
  new URL("../../../../../deployment/", import.meta.url),
);
const remote = path.join(deployment, "remote-apps");

function documents(content: string) {
  return parseAllDocuments(content)
    .map((document) => {
      assert.deepEqual(document.errors, []);
      return document.toJS();
    })
    .filter(Boolean);
}

function find<T>(
  docs: ReturnType<typeof documents>,
  kind: string,
  name: string,
): T {
  const item = docs.find(
    (doc) => doc.kind === kind && doc.metadata.name === name,
  );
  assert.ok(item, `Expected ${kind} ${name}`);
  return item as T;
}

/** Render only tracked synthetic development values with the cluster explicitly disconnected. */
function render(...extra: string[]) {
  const chart = path.join(deployment, "helm");
  return documents(
    execFileSync(
      "helm",
      [
        "template",
        "everything",
        chart,
        "--kubeconfig",
        "/dev/null",
        "--namespace",
        "home-fixture",
        "-f",
        path.join(chart, "values.dev.yaml"),
        ...extra,
      ],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    ),
  );
}

test("the home profile is opt-in and leaves the Fleet registry and viewer ingress unchanged", () => {
  const home = render();
  const enrolled = render(
    "-f",
    path.join(remote, "home-values.example.yaml"),
    "--set-string",
    "secrets.app-target.profile\\.json=fixture",
  );
  const spec = (docs: ReturnType<typeof documents>, name: string) =>
    find<V1StatefulSet>(docs, "StatefulSet", name).spec!.template.spec!;
  const env = (docs: ReturnType<typeof documents>, name: string, key: string) =>
    spec(docs, name).containers[0]!.env!.find((entry) => entry.name === key);
  assert.equal(env(home, "artifact", "APP_TARGET_PROFILE_FILE")?.value, "");
  assert.equal(
    env(home, "everything", "APP_DEPLOYMENT_OWNER_SUBJECT")?.value,
    "",
  );
  assert.equal(
    env(enrolled, "artifact", "APP_TARGET_PROFILE_FILE")?.value,
    "/var/run/remote-apps/profile.json",
  );
  assert.deepEqual(
    env(enrolled, "everything", "FLEET_REGISTRY"),
    env(home, "everything", "FLEET_REGISTRY"),
  );
  assert.equal(
    spec(enrolled, "artifact").volumes?.find((v) => v.name === "remote-apps")
      ?.secret?.secretName,
    "app-target",
  );
  assert.equal(
    home.some((d) => d.kind === "Secret" && d.metadata.name === "app-target"),
    false,
  );
  assert.deepEqual(
    home.filter((d) => d.kind === "Ingress"),
    enrolled.filter((d) => d.kind === "Ingress"),
  );
});

test("the remote registry owns storage, the gateway requires client identity and the controller only has namespace roles", () => {
  const docs = ["registry", "prerequisites", "serving"].flatMap((name) =>
    documents(readFileSync(path.join(remote, name + ".yaml"), "utf8")),
  );
  assert.ok(
    docs.every(
      (d) =>
        !["Ingress", "ClusterRole", "ClusterRoleBinding", "Secret"].includes(
          d.kind,
        ),
    ),
  );
  for (const name of ["app-registry", "app-serving"])
    assert.equal(
      find<V1Service>(docs, "Service", name).spec?.type,
      "ClusterIP",
    );
  const registry = find<V1StatefulSet>(
    docs,
    "StatefulSet",
    "app-registry",
  ).spec!;
  assert.equal(registry.replicas, 1);
  assert.ok(
    registry.template.spec?.volumes?.some(
      (v) => v.persistentVolumeClaim?.claimName === "app-registry",
    ),
  );
  assert.ok(
    registry.template.spec?.volumes?.some((v) =>
      v.downwardAPI?.items?.some(
        (i) => i.fieldRef?.fieldPath === "metadata.uid",
      ),
    ),
  );
  const site = find<V1Deployment>(docs, "Deployment", "app-serving").spec!
    .template.spec!;
  assert.equal(site.automountServiceAccountToken, false);
  assert.ok(
    site.containers.some((c) =>
      c.command?.includes("build/placement/bootstrap/remote-static.js"),
    ),
  );
  const gateway = find<V1ConfigMap>(docs, "ConfigMap", "app-serving").data![
    "nginx.conf"
  ]!;
  assert.match(gateway, /ssl_verify_client on/);
  assert.match(
    gateway,
    /proxy_pass http:\/\/\$workload\.example-apps-artifacts\.svc\.cluster\.local:80/,
  );
  const policy = find<{ spec: { ingress: { from: V1NetworkPolicyPeer[] }[] } }>(
    docs,
    "NetworkPolicy",
    "app-boundary",
  ).spec!;
  assert.equal(
    policy.ingress![0]!.from![0]!.podSelector?.matchLabels?.app,
    "app-serving",
  );
  for (const role of docs.filter((d) => d.kind === "Role") as V1Role[]) {
    assert.ok(role.metadata?.namespace?.startsWith("example-apps"));
    assert.ok(
      role.rules?.every(
        (rule) => !rule.resources?.includes("*") && !rule.verbs.includes("*"),
      ),
    );
  }
  for (const binding of docs.filter(
    (d) => d.kind === "RoleBinding",
  ) as V1RoleBinding[])
    assert.equal(binding.roleRef.kind, "Role");
});
