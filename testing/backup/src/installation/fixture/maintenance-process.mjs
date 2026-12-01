// Run the stock operator host and process supervisor in a separate disposable process.
// Only its ordinary workload and namespaced Kubernetes inventory are synthetic.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApplicationDatabase } from "../../../../../services/everything/build/persistence/factory/application-database.js";
import { openSavedStateHost } from "../../../../../services/everything/build/backup/factory/saved-state-host.js";
import { savedStateSessions } from "../../../../../services/everything/build/backup/factory/saved-state-application.js";
import { SavedStateRuntime } from "../../../../../services/everything/build/backup/adapter/saved-state-runtime.js";
import { ordinaryDatabaseClient } from "../../../../../services/everything/build/backup/adapter/saved-state-writers.js";
import { parkWorkspaceWrites } from "../../../../../services/everything/build/backup/adapter/workspace-retirement.js";
import { WorkspaceClaimWriters } from "../../../../../services/everything/build/backup/adapter/workspace-writers.js";

let db,
  host,
  ordinary,
  runtime,
  launches = 0;
let closing;
function close() {
  closing ??= (async () => {
    try {
      if (host) await host.app.close();
      else await runtime?.park();
    } finally {
      if (db?.isInitialized) await db.destroy();
    }
  })();
  return closing;
}
process.once(
  "disconnect",
  () =>
    void close().then(
      () => process.exit(0),
      () => process.exit(1),
    ),
);

async function execute(command, data) {
  if (command === "boot") {
    const { dir, oidc, operator, key, publicOrigin, port } = data;
    db = createApplicationDatabase({
      databaseUrl: "postgresql://everything@fixture.invalid:34876/everything",
      databasePassword: "fixture",
    });
    db.setOptions({ host: dir });
    await db.initialize();
    const authority = savedStateSessions(
      { ...oidc, publicOrigin, sessionEncryptionKey: key },
      db,
    );
    const workloads = new WorkspaceClaimWriters(
      { listNamespacedStatefulSet: async () => ({ items: [] }) },
      { listNamespacedPod: async () => ({ items: [] }) },
      "isolated",
      "workspace",
    );
    runtime = new SavedStateRuntime(() => {
      launches++;
      const child = spawn(
        process.execPath,
        [fileURLToPath(new URL("./ordinary-writer.mjs", import.meta.url))],
        {
          detached: true,
          env: { HOME: dir },
          stdio: ["ignore", "ignore", "inherit", "ipc"],
        },
      );
      ordinary = child;
      child.once("exit", (_code, signal) => {
        writeFileSync(
          join(dir, "writer-" + child.pid + ".exit"),
          String(signal),
          { mode: 0o600 },
        );
        if (ordinary === child) ordinary = undefined;
      });
      return child;
    }, parkWorkspaceWrites);
    host = await openSavedStateHost(
      {
        backup: {
          operator,
          socket: join(dir, "private/helper.sock"),
          authentication: authority.authentication,
        },
        publicOrigin,
        journal: join(dir, "workspace-fence"),
        controlSocket: join(dir, "private/workspace-writers.sock"),
      },
      db,
      authority.sessions,
      runtime,
      workloads,
      async () => {},
    );
    const address = await host.app.listen({ host: "127.0.0.1", port });
    return { address, held: host.writers.held, launches };
  }
  if (command === "state")
    return { held: host.writers.held, ordinary: ordinary?.pid };
  if (command === "active") {
    const active = once(ordinary, "message");
    ordinary.send({ ...data, applicationName: ordinaryDatabaseClient });
    if ((await active)[0] !== "active") throw Error("Writer did not start.");
    return ordinary.pid;
  }
  if (command === "close") {
    await close();
    return true;
  }
  throw Error("Unknown fixture command.");
}
process.on("message", async ({ command, data }) => {
  try {
    const result = await execute(command, data);
    process.send({ result }, () => {
      if (command === "close") process.disconnect();
    });
  } catch {
    process.send({ failed: true });
  }
});
