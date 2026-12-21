// Render the real chart and inspect only resource identities, mounts, bindings and RBAC.
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../../../../", import.meta.url));
const { parseAllDocuments } = createRequire(
  new URL("../../../../../services/artifact/package.json", import.meta.url),
)("yaml");
function render(enabled) {
  const args = [
    "template",
    "fixture",
    "deployment/helm",
    "--namespace",
    "portable",
    "--values",
    "deployment/helm/values.dev.yaml",
  ];
  for (const file of [
    "workloads",
    "service-accounts",
    "persistent-volume-claims",
  ])
    args.push("--show-only", "templates/" + file + ".yaml");
  if (enabled)
    args.push("--set-string", "backup.operatorSubject=fixture-human");
  return parseAllDocuments(
    execFileSync("helm", args, {
      cwd: repo,
      encoding: "utf8",
      maxBuffer: 4 << 20,
    }),
  ).map((doc) => doc.toJS());
}
test("backup operator overlay isolates owner authority, sockets and persistent staging", () => {
  const base = render(false),
    configured = render(true);
  const pod = (docs, name) =>
    docs.find((o) => o.kind === "StatefulSet" && o.metadata.name === name).spec
      .template.spec;
  const enabled = pod(configured, "everything"),
    disabled = pod(base, "everything");
  assert.ok(!disabled.initContainers.some((c) => c.name.startsWith("backup-")));
  assert.ok(!disabled.volumes.some((v) => v.name.startsWith("backup-")));
  const api = enabled.containers.find((c) => c.name === "api"),
    owners = enabled.initContainers.filter((c) => c.name.startsWith("backup-"));
  assert.equal(owners.length, 4);
  assert.deepEqual(
    api.volumeMounts
      .filter((m) => m.name.startsWith("backup-"))
      .map((m) => m.name),
    ["backup-api"],
  );
  assert.equal(
    api.env.find((e) => e.name === "BACKUP_OPERATOR_SUBJECT").value,
    "fixture-human",
  );
  const helper = owners.find((c) => c.name === "backup-helper");
  // Only Everything reads the actual home. The catalog has a dedicated, fixed-path socket.
  const all = [...enabled.containers, ...enabled.initContainers];
  const mountedBy = (volume) =>
    all.filter((c) => c.volumeMounts?.some((m) => m.name === volume));
  assert.deepEqual(
    mountedBy("fleet").map((c) => c.name),
    ["api"],
  );
  assert.equal(
    api.volumeMounts.find((m) => m.name === "fleet").mountPath,
    "/fleet",
  );
  assert.equal(api.env.find((e) => e.name === "FLEET_HOME").value, "/fleet");
  const clients = mountedBy("fleet-definitions-rpc");
  assert.deepEqual(clients.map((c) => c.name).sort(), [
    "api",
    "backup-workspace-catalog",
  ]);
  for (const client of clients) {
    const mount = client.volumeMounts.find(
      (m) => m.name === "fleet-definitions-rpc",
    );
    assert.equal(
      client.env.find((e) => e.name === "BACKUP_FLEET_CONTROL").value,
      mount.mountPath + "/private/control.sock",
    );
  }
  assert.ok(!helper.env.some((e) => e.name === "BACKUP_FLEET_CONTROL"));
  assert.equal(
    helper.env.find((e) => e.name === "BACKUP_SOCKET").value,
    api.env.find((e) => e.name === "BACKUP_SOCKET").value,
  );
  assert.ok(
    !helper.env.some((e) => e.valueFrom || e.name === "BACKUP_STORAGE_DRIVER"),
  );
  assert.ok(
    owners.every((c) =>
      c.volumeMounts.some(
        (m) =>
          m.name === "backup-no-token" &&
          m.mountPath === "/var/run/secrets/kubernetes.io/serviceaccount",
      ),
    ),
  );
  assert.ok(
    owners.every(
      (c) =>
        !c.volumeMounts.some((m) =>
          ["docker-socket", "fleet", "upgrader-token", "state"].includes(
            m.name,
          ),
        ),
    ),
  );
  for (const name of ["backup-jobs", "backup-journal"]) {
    const claim = enabled.volumes.find((v) => v.name === name)
      .persistentVolumeClaim.claimName;
    assert.ok(
      configured.some(
        (o) =>
          o.kind === "PersistentVolumeClaim" &&
          o.metadata.name === claim &&
          o.metadata.annotations["helm.sh/resource-policy"] === "keep",
      ),
    );
  }
  assert.ok(
    pod(configured, "postgres").containers[0].args.includes(
      "max_prepared_transactions=8",
    ),
  );
  const rules = (docs) =>
    docs.filter((o) =>
      ["Role", "ClusterRole", "RoleBinding", "ClusterRoleBinding"].includes(
        o.kind,
      ),
    );
  assert.deepEqual(rules(configured), rules(base));
});
