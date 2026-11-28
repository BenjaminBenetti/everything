import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { savedStateSessions } from "../../../../../services/everything/build/backup/factory/saved-state-application.js";
import { ordinaryDatabaseClient } from "../../../../../services/everything/build/backup/adapter/saved-state-writers.js";

/** Drive an ordinary writer to its database write boundary, then hard-restart the actual
 * operator listener and supervisor once the coordinator has durably decided replacement. */
export async function runtimeFixture(dir, db, note, realm, key, site) {
  const publicOrigin = "https://" + site + ".invalid";
  const credentials = {
    username: "operator-" + site,
    password: realm.password,
  };
  const { sessions } = savedStateSessions(
    { ...realm.oidc, publicOrigin, sessionEncryptionKey: key },
    db,
  );
  let child, address;
  function call(command, data) {
    return new Promise((resolve, reject) => {
      const peer = child;
      const finish = (error, result) => {
        clearTimeout(timer);
        peer.off("message", reply);
        peer.off("exit", exited);
        if (error) reject(error);
        else resolve(result);
      };
      const exited = () =>
        finish(new Error("Maintenance fixture exited during " + command));
      const reply = (msg) =>
        finish(
          msg.failed
            ? new Error("Maintenance fixture failed during " + command)
            : undefined,
          msg.result,
        );
      const timer = setTimeout(
        () =>
          finish(new Error("Maintenance fixture timed out during " + command)),
        12000,
      );
      peer.once("message", reply);
      peer.once("exit", exited);
      peer.send({ command, data }, (error) => {
        if (error) finish(error);
      });
    });
  }
  async function boot() {
    child = spawn(
      process.execPath,
      [fileURLToPath(new URL("./maintenance-process.mjs", import.meta.url))],
      {
        env: { HOME: dir },
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      },
    );
    try {
      const state = await call("boot", {
        dir,
        oidc: realm.oidc,
        operator: realm.extra,
        key,
        publicOrigin,
        port: address ? Number(new URL(address).port) : 0,
      });
      address = state.address;
      return state;
    } catch (err) {
      if (child.connected) child.disconnect();
      throw err;
    }
  }
  await boot();
  return {
    address: () => address,
    credentials,
    signIn: () => sessions.signIn(credentials),
    memberSignIn: () =>
      sessions.signIn({ username: "member", password: realm.password }),
    async active() {
      const pid = await call("active", { dir, note });
      for (let i = 0; i < 100; i++) {
        const [{ waiting }] = await db.query(
          "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND application_name=$1 AND wait_event='advisory') AS waiting",
          [ordinaryDatabaseClient],
        );
        if (waiting) return pid;
        await delay(15);
      }
      throw new Error("The delayed PostgreSQL writer did not reach its lock.");
    },
    exitSignal: (pid) => readFile(join(dir, "writer-" + pid + ".exit"), "utf8"),
    async restartHeld() {
      const state = await call("state");
      assert.equal(state.held, true);
      assert.equal(state.ordinary, undefined);
      const decision = JSON.parse(
        await readFile(join(dir, "decisions/decision"), "utf8"),
      );
      assert.equal(decision.commit, true);
      const oldPid = child.pid,
        exited = once(child, "exit");
      child.kill("SIGKILL");
      assert.equal((await exited)[1], "SIGKILL");
      const replacement = await boot();
      assert.notEqual(child.pid, oldPid);
      assert.equal(replacement.held, true);
      assert.equal(replacement.launches, 0);
    },
    async close() {
      const exited = once(child, "exit");
      try {
        await call("close");
      } catch (err) {
        if (child.connected) child.disconnect();
        throw err;
      } finally {
        await exited;
      }
    },
  };
}
