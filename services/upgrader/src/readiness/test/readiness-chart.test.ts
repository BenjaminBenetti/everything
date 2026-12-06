import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseAllDocuments } from "yaml";
import { loadApplicationConfig } from "../../application/config/application-config.js";

const chart = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../../deployment/helm",
);
const run = promisify(execFile);

/** A rendered workload or account, as far as these checks read it. */
interface Manifest {
  readonly kind: string;
  readonly metadata: { readonly name: string };
  readonly rules?: unknown[];
  readonly spec?: {
    readonly template: {
      readonly spec: {
        readonly serviceAccountName?: string;
        readonly containers: {
          readonly env?: { name: string; value?: string }[];
          readonly volumeMounts?: { name: string; mountPath: string }[];
        }[];
        readonly volumes?: {
          name: string;
          projected?: {
            sources: { serviceAccountToken?: { audience: string } }[];
          };
        }[];
      };
    };
  };
}

/** Render `chart` (a directory or packaged chart) with the remote cluster's values. */
async function render(source: string): Promise<Manifest[]> {
  const { stdout } = await run(
    "helm",
    [
      "template",
      "everything",
      source,
      "--namespace",
      "everything",
      ...[
        "values.dev.yaml",
        "values.prod.yaml",
        "ci/remote-cluster-settings.yaml",
      ].flatMap((file) => ["--values", path.join(chart, file)]),
    ],
    { maxBuffer: 32 * 1024 * 1024 },
  );
  return parseAllDocuments(stdout)
    .map((document) => document.toJS() as Manifest | null)
    .filter((manifest): manifest is Manifest => manifest !== null);
}

/** A workload's pod spec. */
function pod(manifests: Manifest[], name: string) {
  const workload = manifests.find(
    (manifest) =>
      (manifest.kind === "Deployment" || manifest.kind === "StatefulSet") &&
      manifest.metadata.name === name,
  );
  assert.ok(workload?.spec, `${name} is rendered`);
  return workload.spec.template.spec;
}

/** A container's literal environment; Secret references become placeholders. */
function environment(manifests: Manifest[], name: string): NodeJS.ProcessEnv {
  return Object.fromEntries(
    (pod(manifests, name).containers[0]!.env ?? []).map((variable) => [
      variable.name,
      variable.value ?? "placeholder",
    ]),
  );
}

test("a packaged release's upgrader expects its own chart and version, and only the artifact service asks", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "readiness-chart-"));
  try {
    await run("helm", [
      "package",
      chart,
      "--destination",
      directory,
      "--version",
      "9.8.7",
      "--app-version",
      "9.8.7",
    ]);
    const manifests = await render(
      path.join(directory, "everything-9.8.7.tgz"),
    );
    const config = loadApplicationConfig(environment(manifests, "upgrader"));
    // Helm records a revision's chart as <name>-<version>.
    assert.equal(config.expectedChart, "everything-9.8.7");
    assert.equal(
      config.readinessCaller.username,
      "system:serviceaccount:everything:artifact",
    );
    assert.equal(
      config.caller.username,
      "system:serviceaccount:everything:everything",
    );

    // The artifact pod runs as that account, with a token for the upgrader's audience alone.
    const artifact = pod(manifests, "artifact");
    assert.equal(artifact.serviceAccountName, "artifact");
    const tokens = (artifact.volumes ?? []).flatMap(
      (volume) =>
        volume.projected?.sources.flatMap((source) =>
          source.serviceAccountToken
            ? [
                {
                  volume: volume.name,
                  audience: source.serviceAccountToken.audience,
                },
              ]
            : [],
        ) ?? [],
    );
    assert.deepEqual(tokens, [
      { volume: "upgrader-token", audience: config.caller.audience },
    ]);
    const artifactEnvironment = environment(manifests, "artifact");
    const mount = artifact.containers[0]!.volumeMounts?.find(
      (volume) => volume.name === "upgrader-token",
    );
    assert.equal(
      artifactEnvironment.UPGRADER_TOKEN_FILE,
      `${mount?.mountPath}/token`,
    );
    assert.equal(artifactEnvironment.UPGRADER_URL, "http://upgrader:8080");
    // The artifact service names the same chart, so only a pod of this chart version is answered
    // committed; the revision number is never part of it, since a rollback creates a newer one.
    assert.equal(artifactEnvironment.UPGRADER_CHART, config.expectedChart);
    assert.doesNotMatch(
      JSON.stringify(artifact.containers[0]!.env),
      /REVISION/i,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the upgrader refuses a readiness caller that is also the upgrade caller", () => {
  const environment = {
    RELEASE_NAME: "everything",
    RELEASE_NAMESPACE: "everything",
    SETTINGS_FILE: "/settings/values.yaml",
    CURRENT_VERSION: "1.2.3",
    TOKEN_AUDIENCE: "everything-upgrader",
    CALLER_SERVICE_ACCOUNT: "everything",
    CHART_NAME: "everything",
  };
  assert.throws(() =>
    loadApplicationConfig({
      ...environment,
      READINESS_CALLER_SERVICE_ACCOUNT: "everything",
    }),
  );
  assert.throws(() => loadApplicationConfig(environment));
  assert.equal(
    loadApplicationConfig({
      ...environment,
      READINESS_CALLER_SERVICE_ACCOUNT: "artifact",
    }).expectedChart,
    "everything-1.2.3",
  );
});
