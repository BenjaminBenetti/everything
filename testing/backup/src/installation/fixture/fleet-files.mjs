import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { serveFleetControl } from "../../../../../services/everything/build/backup/adapter/fleet-control.js";
import { FleetMaintenance } from "../../../../../services/everything/build/backup/adapter/fleet-maintenance.js";
import { fleetHome } from "../../../../../services/everything/build/fleet/model/fleet-home.js";
import { FleetRemoteSetup } from "../../../../../services/everything/build/fleet/service/fleet-remote-setup.js";

/** Everything's real folder owner, private socket and startup binding. No Fleet binary or cluster. */
export async function fleetFolder(root, site, writers, legacy) {
  const home = fleetHome(join(root, "fleet-home"));
  const controlPath = join(root, "fleet-private", "control.sock");
  const state = join(home.state, "state.json");
  const events = [];
  await mkdir(join(home.state, "extra"), { recursive: true });
  await writeFile(join(home.state, "extra", "data"), Buffer.from([0, 255, 71]));
  await writeFile(home.mcpToken, "local-" + site);
  await writeFile(join(home.state, "kube_clusters.json"), "binding-" + site);
  await writeFile(
    home.config,
    JSON.stringify({ theme_settings: { name: site } }),
  );
  await writeFile(
    state,
    JSON.stringify({
      fleets: {
        team: {
          remote: "git@fixture.invalid:team",
          settings: {
            claude_code_mount: true,
            codex_mount: true,
            gh_mount: true,
            future: site,
          },
          instances: [{ name: "record-" + site }],
        },
      },
    }),
  );
  let startup, onCommit;
  const remote = new FleetRemoteSetup(home, {
    gatewayUrl: "http://" + site + ".invalid",
  });
  const supervisor = () =>
    new FleetMaintenance(home, () => ({
      start() {
        events.push("start");
        startup = remote.apply();
      },
      async close() {
        await startup;
        events.push("stop");
      },
    }));
  let host = supervisor();
  await host.open();
  await startup;
  const json = async (file) => JSON.parse(await readFile(file, "utf8"));
  // The expanded release test runs its writer gate in a separate disposable process.
  const gate = writers ?? {
    async duringHold(id, work) {
      const plan = await json(join(root, "workspace-fence/hold"));
      assert.equal(plan.id, id);
      assert.ok(plan.targets);
      if (onCommit && (await json(join(root, "decisions/decision"))).commit) {
        await onCommit();
        onCommit = undefined;
      }
      return work();
    },
  };
  const serve = (writers) =>
    serveFleetControl(
      controlPath,
      host,
      writers,
      () => legacy ?? assert.fail("New transfers must not use Fleet RPC."),
    );
  let control = await serve(gate);
  async function close() {
    await new Promise((resolve) => control.close(resolve));
    await host.close();
  }
  return {
    events,
    home,
    controlPath,
    close,
    probe: () => host.probe(),
    /** Recreate the enrolled host without rewriting the live files or booting an old writer. */
    async restartHeld(recoveredWriters) {
      await close();
      host = supervisor();
      await host.open();
      assert.throws(() => host.probe());
      control = await serve(recoveredWriters);
    },
    atCommit(action) {
      onCommit = action;
    },
    async edit() {
      await writeFile(state, "after export");
    },
    async verify() {
      await startup;
      assert.equal(onCommit, undefined);
      const config = await json(home.config);
      assert.equal(config.theme_settings.name, "source");
      assert.equal(
        config.remote_mcp_settings.gateway_url,
        "http://" + site + ".invalid",
      );
      assert.equal(await readFile(home.mcpToken, "utf8"), "local-" + site);
      assert.equal(
        await readFile(join(home.state, "kube_clusters.json"), "utf8"),
        "binding-" + site,
      );
      const team = (await json(state)).fleets.team;
      assert.equal(team.settings.future, "source");
      assert.deepEqual(team.instances, [{ name: "record-source" }]);
      assert.deepEqual(
        await readFile(join(home.state, "extra", "data")),
        Buffer.from([0, 255, 71]),
      );
    },
  };
}
