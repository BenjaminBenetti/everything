import { nativeAdmission } from "./native-registry.mjs";
import { KeycloakAppApiClients } from "../../../../../services/artifact/build/capability/adapter/keycloak-app-api-clients.js";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, mkdir, writeFile, open, cp } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:net";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
async function localPort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((r) => socket.close(r));
  return port;
}
/** The unmodified official Keycloak distribution plus the release provider, in its own data
 * directory. Human passwords, internal capabilities and application client secrets are synthetic. */
export async function nativeRealm(dir, site, person, app, driver) {
  const source = process.env.FIXTURE_KEYCLOAK_DIST,
    java = process.env.FIXTURE_JAVA_HOME;
  assert.ok(
    source && java,
    "Set the two disposable Keycloak tool paths to run this test.",
  );
  const home = join(dir, "keycloak"),
    port = await localPort(),
    upstream = "http://127.0.0.1:" + port;
  const admission = await nativeAdmission(dir, driver, "realm", upstream);
  const origin = admission.url + "/auth";
  await cp(source, home, {
    recursive: true,
    filter: (path) => !path.startsWith(source + "/data"),
  });
  const realm = JSON.parse(
    await readFile(
      new URL(
        "../../../../../deployment/helm/files/keycloak/everything-realm.json",
        import.meta.url,
      ),
    ),
  );
  const extra = randomUUID(),
    values = {};
  for (const client of realm.clients) {
    values[client.clientId] = randomBytes(24).toString("hex");
    client.secret = values[client.clientId];
  }
  const password = randomBytes(20).toString("hex"),
    token = randomBytes(32).toString("hex");
  for (const [id, username] of [
    [person, "member"],
    [extra, "operator-" + site],
  ]) {
    realm.users.push({
      id,
      username,
      enabled: true,
      email: username + "@example.invalid",
      firstName: "Fixture",
      lastName: "Person",
      emailVerified: true,
      credentials: [{ type: "password", value: password, temporary: false }],
    });
  }
  await mkdir(join(home, "data/import"), { recursive: true });
  await writeFile(
    join(home, "data/import/everything-realm.json"),
    JSON.stringify(realm),
    { mode: 0o600 },
  );
  const log = await open(join(dir, "keycloak.log"), "w", 0o600);
  const child = spawn(
    join(home, "bin/kc.sh"),
    [
      "start-dev",
      "--http-host=127.0.0.1",
      "--http-port=" + port,
      "--cache=local",
      "--http-relative-path=/auth",
      "--import-realm",
    ],
    {
      env: {
        PATH: java + "/bin:/usr/bin:/bin",
        HOME: dir,
        JAVA_HOME: java,
        JAVA_OPTS_APPEND:
          "-Xmx320m -XX:ActiveProcessorCount=1 -Djavax.net.ssl.trustStore=" +
          process.env.FIXTURE_TRUSTSTORE +
          " -Djavax.net.ssl.trustStorePassword=changeit -Duser.home=" +
          dir,
        KC_HOSTNAME: origin,
        EVERYTHING_REALM: "everything",
        BACKUP_REALM_TOKEN: token,
        BACKUP_OPERATOR_SUBJECT: extra,
      },
      stdio: ["ignore", log.fd, log.fd],
    },
  );
  const closed = once(child, "exit");
  await log.close();
  async function close() {
    await admission.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await closed;
    }
  }
  const endpoint = origin + "/realms/everything/everything-backup";
  async function command(verb, data) {
    const res = await fetch(endpoint + "/" + verb, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: data ? JSON.stringify(data) : undefined,
    });
    assert.equal(res.status, 200, verb + " on native Keycloak");
    return res.json();
  }
  async function login(client, secret, username, pw) {
    const form = new URLSearchParams({
      grant_type: username ? "password" : "client_credentials",
      client_id: client,
      client_secret: secret,
    });
    if (username) {
      form.set("username", username);
      form.set("password", pw);
    }
    const res = await fetch(
      origin + "/realms/everything/protocol/openid-connect/token",
      { method: "POST", body: form },
    );
    if (res.status !== 200) return;
    const { access_token } = await res.json();
    return JSON.parse(Buffer.from(access_token.split(".")[1], "base64url"));
  }
  try {
    let ready = false;
    for (let i = 0; i < 360; i++) {
      if (child.exitCode !== null) break;
      try {
        const r = await fetch(
          origin + "/realms/everything/.well-known/openid-configuration",
        );
        if (r.status === 200) {
          ready = true;
          break;
        }
      } catch {}
      await sleep(250);
    }
    if (!ready) {
      const tail = (await readFile(join(dir, "keycloak.log"), "utf8"))
        .split("\n")
        .filter((s) => s.includes("ERROR"))
        .slice(-2);
      throw new Error(
        "Native identity fixture did not start. " +
          tail.map((s) => s.slice(0, 180)).join(" "),
      );
    }
    const doc = await command("snapshot");
    assert.equal(doc.users.length, 2);
    if (site === "source") {
      doc.apps = [{ id: app, owner: person }];
      await command("check", doc);
      await command("replace", doc);
      const result = await command("snapshot");
      assert.deepEqual(result.apps, doc.apps);
    }
    assert.equal(
      (
        await login(
          "everything-web",
          values["everything-web"],
          "member",
          password,
        )
      ).sub,
      person,
    );
    async function appLogin() {
      const provisioner = "everything-app-provisioner";
      const clients = new KeycloakAppApiClients(
        {
          async token() {
            const token = await fetch(
              origin + "/realms/everything/protocol/openid-connect/token",
              {
                method: "POST",
                body: new URLSearchParams({
                  grant_type: "client_credentials",
                  client_id: provisioner,
                  client_secret: values[provisioner],
                }),
              },
            );
            assert.equal(token.status, 200);
            return (await token.json()).access_token;
          },
        },
        {
          adminUrl: origin + "/admin/realms/everything",
          audience: "everything-api",
        },
      );
      const client = await clients.ensure(app, person);
      return login(client.clientId, client.clientSecret);
    }
    return {
      admission,
      endpoint,
      oidc: {
        issuer: origin + "/realms/everything",
        audience: "everything-api",
        protocolUrl: origin + "/realms/everything/protocol/openid-connect",
        jwksUrl: origin + "/realms/everything/protocol/openid-connect/certs",
        clientId: "everything-web",
        clientSecret: values["everything-web"],
      },
      token,
      password,
      extra,
      command,
      close,
      appLogin,
      login: (pw) =>
        login("everything-web", values["everything-web"], "member", pw),
      operator: () =>
        login(
          "everything-web",
          values["everything-web"],
          "operator-" + site,
          password,
        ),
    };
  } catch (e) {
    await close();
    throw e;
  }
}
