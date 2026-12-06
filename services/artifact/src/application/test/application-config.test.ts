import assert from "node:assert/strict";
import { test } from "node:test";
import { loadApplicationConfig } from "../config/application-config.js";

/** A minimal non-secret deployment fixture independent of process.env. */
function environment(): NodeJS.ProcessEnv {
  return {
    PUBLIC_ORIGIN: "https://everything.test",
    ARTIFACT_ORIGIN: "https://artifacts.everything.test",
    PUBLIC_APPS_ORIGIN: "https://public-apps.everything.test",
    ARTIFACT_INTERNAL_HOSTNAMES: "artifact.everything.svc.cluster.local",
    PUBLIC_APPS_INTERNAL_HOSTNAMES: "public-apps.everything.svc.cluster.local",
    OIDC_ISSUER: "https://everything.test/auth/realms/everything",
    OIDC_JWKS_URL: "http://keycloak:8080/certs",
    OIDC_AUDIENCE: "everything-artifact",
    EVERYTHING_API_URL: "http://everything.everything.svc.cluster.local:8080",
    EVERYTHING_API_AUDIENCE: "everything-api",
    KEYCLOAK_ADMIN_URL: "http://keycloak:8080/auth/admin/realms/everything",
    KEYCLOAK_PROTOCOL_URL:
      "http://keycloak:8080/auth/realms/everything/protocol/openid-connect",
    APP_PROVISIONER_CLIENT_ID: "everything-app-provisioner",
    APP_PROVISIONER_CLIENT_SECRET: "test-only",
    EVERYTHING_SERVICE_CLIENT_ID: "everything-service",
    UPGRADER_URL: "http://upgrader.everything.svc.cluster.local:8080",
    UPGRADER_TOKEN_FILE: "/var/run/secrets/upgrader/token",
    UPGRADER_CHART: "everything-0.18.0",
    DATABASE_URL: "postgresql://artifact@postgres:5432/artifact",
    DATABASE_PASSWORD: "test-only",
    ARTIFACT_DATA_DATABASE: "artifact_data",
    ARTIFACT_DATABASE_HOST: "postgres.everything.svc.cluster.local:5433",
    CONTENT_DIRECTORY: "/content",
    ARTIFACT_NAMESPACE: "everything-artifacts",
    BUILD_NAMESPACE: "everything-builds",
    REGISTRY_URL: "http://registry:5000",
    REGISTRY_USERNAME: "everything",
    REGISTRY_PASSWORD: "test-only",
    REGISTRY_PUSH_HOST: "registry.everything.svc.cluster.local:5000",
    REGISTRY_PULL_HOST: "localhost:30500",
    REGISTRY_PULL_SECRET: "registry-pull",
    REGISTRY_PUSH_SECRET: "registry-push",
    BUILD_SOURCE_URL: "http://artifact.everything.svc.cluster.local:8081",
    BUILDKIT_IMAGE: "moby/buildkit:v0.33.1-rootless",
  };
}

test("defaults the two ports and splits the artifact database address", () => {
  const config = loadApplicationConfig(environment());
  assert.deepEqual(
    [config.port, config.internalPort, config.publicAppsPort],
    [8080, 8081, 8082],
  );
  assert.equal(config.publicAppsOrigin, "https://public-apps.everything.test");
  assert.deepEqual(config.artifactData, {
    database: "artifact_data",
    host: "postgres.everything.svc.cluster.local",
    port: 5433,
  });
  assert.equal(config.cluster.storageClassName, "");
});

test("scoped app clients' callers and readiness checks come from fixed deployment settings", () => {
  const { appApi } = loadApplicationConfig(environment());
  assert.equal(appApi.everythingClientId, "everything-service");
  assert.equal(
    appApi.everythingSupportUrl,
    "http://everything.everything.svc.cluster.local:8080/internal/app-clients",
  );
  assert.equal(
    appApi.backupSupportUrl,
    "http://keycloak:8080/auth/realms/everything/everything-backup/capabilities",
  );
  assert.deepEqual(appApi.upgrader, {
    url: "http://upgrader.everything.svc.cluster.local:8080",
    tokenFile: "/var/run/secrets/upgrader/token",
    chart: "everything-0.18.0",
  });
  for (const override of [
    { EVERYTHING_SERVICE_CLIENT_ID: undefined },
    { EVERYTHING_SERVICE_CLIENT_ID: "" },
    { UPGRADER_URL: undefined },
    { UPGRADER_URL: "http://upgrader:8080/path" },
    { UPGRADER_URL: "upgrader:8080" },
    { UPGRADER_TOKEN_FILE: undefined },
    { UPGRADER_TOKEN_FILE: "relative/token" },
    { UPGRADER_CHART: undefined },
    { UPGRADER_CHART: "" },
    { UPGRADER_CHART: "everything" },
    { UPGRADER_CHART: "everything-0.18" },
    { UPGRADER_CHART: "everything-0.18.0 --all" },
    { UPGRADER_CHART: "../everything-0.18.0" },
  ])
    assert.throws(
      () => loadApplicationConfig({ ...environment(), ...override }),
      JSON.stringify(override),
    );
});

test("with backups enabled, the scoped client protocol is asked of Everything's saved-state host", () => {
  const saved =
    "http://backup-settings.everything.svc.cluster.local:8084/internal/app-clients";
  const { appApi } = loadApplicationConfig({
    ...environment(),
    EVERYTHING_APP_CLIENT_SUPPORT_URL: saved,
  });
  assert.equal(appApi.everythingSupportUrl, saved);
  // Only that one fixed path, on a host of its own.
  for (const value of [
    "",
    "backup-settings:8084/internal/app-clients",
    "http://backup-settings:8084/internal/app-clients/",
    "http://backup-settings:8084/v1/settings/backup",
    "http://backup-settings:8084/internal/app-clients?x=1",
    "http://backup-settings:8084/a/internal/app-clients",
  ])
    assert.throws(
      () =>
        loadApplicationConfig({
          ...environment(),
          EVERYTHING_APP_CLIENT_SUPPORT_URL: value,
        }),
      value,
    );
});

test("this service's own audience can't be the scoped app clients' audience", () => {
  assert.throws(
    () =>
      loadApplicationConfig({
        ...environment(),
        OIDC_AUDIENCE: "everything-app-api",
      }),
    /OIDC_AUDIENCE must differ from the app client audience everything-app-api/,
  );
  // The stock audience, and one that merely contains the reserved name, are accepted.
  for (const audience of ["everything-artifact", "everything-app-api-other"])
    assert.equal(
      loadApplicationConfig({ ...environment(), OIDC_AUDIENCE: audience })
        .audience,
      audience,
    );
});

test("rejects invalid deployment input", () => {
  for (const override of [
    { ARTIFACT_ORIGIN: "https://artifacts.test/path" },
    { CONTENT_DIRECTORY: "relative" },
    { ARTIFACT_NAMESPACE: "Not_A_Namespace" },
    { REGISTRY_PULL_HOST: "localhost:30500/path" },
    { REGISTRY_PASSWORD: undefined },
    { INTERNAL_PORT: "70000" },
    { ARTIFACT_INTERNAL_HOSTNAMES: undefined },
    { PUBLIC_APPS_INTERNAL_HOSTNAMES: "" },
    { PUBLIC_APPS_INTERNAL_HOSTNAMES: "public-apps.everything.svc:8082" },
    { PUBLIC_APPS_INTERNAL_HOSTNAMES: "http://public-apps" },
    { ARTIFACT_INTERNAL_HOSTNAMES: "artifact,,artifact.everything" },
    { ARTIFACT_INTERNAL_HOSTNAMES: "artifact.everything.1" },
  ])
    assert.throws(() =>
      loadApplicationConfig({ ...environment(), ...override }),
    );
});

test("public apps need a cookie host apart from the artifact host's and the application's", () => {
  // Browsers scope cookies by hostname, not port or scheme: each of these would hand private apps'
  // own cookies, or Everything's, to every public app.
  for (const override of [
    { PUBLIC_APPS_ORIGIN: "https://artifacts.everything.test" },
    { PUBLIC_APPS_ORIGIN: "https://everything.test" },
    { PUBLIC_APPS_ORIGIN: "https://ARTIFACTS.everything.test:443" },
    { PUBLIC_APPS_ORIGIN: "http://artifacts.everything.test:8082" },
    { PUBLIC_APPS_ORIGIN: "https://Artifacts.Everything.Test.:8443" },
    { PUBLIC_APPS_ORIGIN: "http://everything.test.:9000" },
    // The ports the development stack forwards, all on localhost.
    {
      PUBLIC_ORIGIN: "http://localhost:8080",
      ARTIFACT_ORIGIN: "http://localhost:8081",
      PUBLIC_APPS_ORIGIN: "http://localhost:8082",
    },
    {
      PUBLIC_ORIGIN: "http://localhost:8080",
      ARTIFACT_ORIGIN: "http://127.0.0.1:8081",
      PUBLIC_APPS_ORIGIN: "http://LOCALHOST.:8082",
    },
  ])
    assert.throws(
      () => loadApplicationConfig({ ...environment(), ...override }),
      /PUBLIC_APPS_ORIGIN and PUBLIC_APPS_INTERNAL_HOSTNAMES need hostnames apart/,
      JSON.stringify(override),
    );
  for (const override of [
    {},
    // The development stack: another loopback hostname beside localhost.
    {
      PUBLIC_ORIGIN: "http://localhost:8080",
      ARTIFACT_ORIGIN: "http://localhost:8081",
      PUBLIC_APPS_ORIGIN: "http://127.0.0.1:8082",
    },
    { PUBLIC_APPS_ORIGIN: "https://apps.everything.test" },
  ])
    assert.equal(
      loadApplicationConfig({ ...environment(), ...override }).publicAppsOrigin,
      override.PUBLIC_APPS_ORIGIN ?? "https://public-apps.everything.test",
    );
});

test("each viewer host serves its origin's hostname and its internal ones, which the other never serves", () => {
  const config = loadApplicationConfig({
    ...environment(),
    PUBLIC_ORIGIN: "http://localhost:8080",
    ARTIFACT_ORIGIN: "http://LOCALHOST.:8081",
    PUBLIC_APPS_ORIGIN: "http://127.0.0.1:8082",
    ARTIFACT_INTERNAL_HOSTNAMES:
      "Artifact.Everything.svc.cluster.local.,artifact.everything.svc.cluster.local",
    PUBLIC_APPS_INTERNAL_HOSTNAMES: "public-apps.everything.svc.cluster.local",
  });
  assert.deepEqual(config.viewerHostnames, {
    artifact: ["localhost", "artifact.everything.svc.cluster.local"],
    publicApps: ["127.0.0.1", "public-apps.everything.svc.cluster.local"],
  });
  // An internal hostname of one host that the other host, or the application, also serves would
  // carry cookies between them, whatever its case, trailing dot, or the ports involved.
  for (const override of [
    {
      PUBLIC_APPS_INTERNAL_HOSTNAMES:
        "public-apps.everything.svc.cluster.local,Artifact.Everything.svc.cluster.local.",
    },
    { PUBLIC_APPS_INTERNAL_HOSTNAMES: "artifacts.everything.test" },
    { PUBLIC_APPS_INTERNAL_HOSTNAMES: "everything.test." },
    {
      ARTIFACT_INTERNAL_HOSTNAMES:
        "artifact.everything.svc.cluster.local,PUBLIC-APPS.everything.svc.cluster.local",
    },
    { ARTIFACT_INTERNAL_HOSTNAMES: "public-apps.everything.test" },
    {
      PUBLIC_ORIGIN: "http://localhost:8080",
      ARTIFACT_ORIGIN: "http://localhost:8081",
      PUBLIC_APPS_ORIGIN: "http://127.0.0.1:8082",
      ARTIFACT_INTERNAL_HOSTNAMES: "127.0.0.1",
    },
    {
      PUBLIC_ORIGIN: "http://localhost:8080",
      ARTIFACT_ORIGIN: "http://localhost:8081",
      PUBLIC_APPS_ORIGIN: "http://127.0.0.1:8082",
      PUBLIC_APPS_INTERNAL_HOSTNAMES: "localhost",
    },
  ])
    assert.throws(
      () => loadApplicationConfig({ ...environment(), ...override }),
      /need hostnames apart/,
      JSON.stringify(override),
    );
});
