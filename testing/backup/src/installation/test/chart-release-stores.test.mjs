import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const repo = fileURLToPath(new URL("../../../../../", import.meta.url));
const { parseAllDocuments } = createRequire(
  new URL("../../../../../services/artifact/package.json", import.meta.url),
)("yaml");
function render(telemetry) {
  return parseAllDocuments(
    execFileSync(
      "helm",
      [
        "template",
        "fixture",
        "deployment/helm",
        "--namespace",
        "portable",
        "-f",
        "deployment/helm/values.dev.yaml",
        "--set-string",
        "backup.operatorSubject=fixture-human",
        "--set",
        "services.openobserve.enabled=" + telemetry,
        "--show-only",
        "templates/ingress.yaml",
        "--show-only",
        "templates/workloads.yaml",
        "--show-only",
        "templates/services.yaml",
        "--show-only",
        "templates/persistent-volume-claims.yaml",
      ],
      { cwd: repo, encoding: "utf8", maxBuffer: 4 << 20 },
    ),
  ).map((d) => d.toJS());
}
function pod(resources, name) {
  return resources.find(
    (r) =>
      ["StatefulSet", "Deployment"].includes(r.kind) &&
      r.metadata.name === name,
  )?.spec.template.spec;
}
function env(container, key) {
  return container.env?.find((e) => e.name === key)?.value;
}
function mount(container, name) {
  return container.volumeMounts.find((v) => v.name === name)?.mountPath;
}
test("rendered owner profiles and ordinary registry, realm and telemetry routes", () => {
  for (const enabled of [true, false]) {
    const docs = render(enabled),
      everything = pod(docs, "everything"),
      helper = everything.initContainers.find(
        (c) => c.name === "backup-helper",
      );
    assert.equal(
      env(helper, "BACKUP_OBSERVE_PROFILE"),
      enabled ? "enabled" : "disabled",
    );
    assert.equal(!!mount(helper, "backup-peer-telemetry"), enabled);
    assert.deepEqual(everything.containers[0].args, [
      "node",
      "build/backup/bootstrap/saved-state-host.js",
    ]);
    assert.equal(
      everything.containers[0].livenessProbe.httpGet.port,
      "backup-settings",
    );
    assert.equal(
      docs.find(
        (d) => d.kind === "Service" && d.metadata.name === "backup-settings",
      ).spec.publishNotReadyAddresses,
      true,
    );
    const paths = docs.find(
      (d) => d.kind === "Ingress" && d.metadata.name === "fixture",
    ).spec.rules[0].http.paths;
    assert.equal(
      paths.find((p) => p.path === "/v1/settings/backup").backend.service.name,
      "backup-settings",
    );
    assert.equal(
      paths.find((p) => p.path === "/v1").backend.service.name,
      "everything",
    );
    assert.equal(
      mount(everything.containers[0], "workspace-maintenance"),
      "/workspace-maintenance",
    );
    assert.equal(
      mount(helper, "backup-admission-images"),
      "/run/backup-peers/admission-images",
    );
    const serviceNames = new Set(
      docs.filter((r) => r.kind === "Service").map((r) => r.metadata.name),
    );
    for (const name of [
      "backup-content",
      "backup-images",
      "backup-admission-images",
      "backup-admission-realm",
    ])
      assert.ok(serviceNames.has(name), name);
    const registry = pod(docs, "registry"),
      realm = pod(docs, "keycloak");
    for (const p of [registry, realm]) {
      const gate = p.initContainers.find((c) => c.name === "native-admission");
      assert.equal(gate.command[0], "/usr/local/bin/backup-admission");
      assert.equal(
        mount(gate, "backup-no-token"),
        "/var/run/secrets/kubernetes.io/serviceaccount",
      );
      assert.equal(mount(gate, "admission"), "/admission");
    }
    assert.equal(
      env(registry.containers[0], "REGISTRY_HTTP_ADDR"),
      "127.0.0.1:5001",
    );
    // The registry image's default debug server would otherwise bind :5001 beside the gated
    // listener, so every listener in the shared pod network needs a port of its own.
    const listeners = [
      ...["REGISTRY_HTTP_ADDR", "REGISTRY_HTTP_DEBUG_ADDR"].map((key) =>
        Number(env(registry.containers[0], key)?.split(":").pop()),
      ),
      ...[...registry.containers, ...registry.initContainers].flatMap((c) =>
        (c.ports ?? []).map((p) => p.containerPort),
      ),
    ];
    assert.ok(listeners.every(Number.isInteger), listeners.join(","));
    assert.equal(
      new Set(listeners).size,
      listeners.length,
      listeners.join(","),
    );
    assert.equal(env(realm.containers[0], "KC_HTTP_PORT"), "8082");
    assert.equal(env(realm.containers[0], "KC_HTTP_HOST"), "127.0.0.1");
    assert.equal(
      mount(
        registry.initContainers.find((c) => c.name === "backup-images"),
        "data",
      ),
      "/assets",
    );
    const observe = pod(docs, "openobserve");
    assert.equal(!!observe, enabled);
    assert.equal(serviceNames.has("backup-telemetry"), enabled);
    if (enabled) {
      const main = observe.containers[0],
        owner = observe.initContainers.find((c) => c.name === "retained-data");
      assert.match(main.image, /v1\.1\.2@sha256:/);
      assert.deepEqual(main.command, ["/run/observe-bin/observe-supervisor"]);
      assert.equal(mount(main, "data"), "/data");
      assert.equal(mount(owner, "data"), "/data");
      assert.equal(
        mount(owner, "backup-no-token"),
        "/var/run/secrets/kubernetes.io/serviceaccount",
      );
      assert.equal(main.readinessProbe.httpGet.port, "maintenance");
    }
  }
});
