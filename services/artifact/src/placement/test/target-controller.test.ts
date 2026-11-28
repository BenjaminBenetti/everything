import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { requireAuthentication } from "@everything/security/fastify";
import { errorHandler } from "@everything/errors/fastify";
import { targetController } from "../controller/target-controller.js";
import { DeploymentTargets } from "../service/deployment-targets.js";
import { DeploymentTargetError } from "../error/placement-errors.js";

/** Exercise the authorization boundary again at the infrastructure service. */
test("only the enrolled Everything service identity can test or persist global placement on Artifact", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.setErrorHandler(errorHandler);
  requireAuthentication(app, { verify: async (token) => ({ subject: token }) });
  let saved = "local";
  let reachable = true;
  const targets = new DeploymentTargets(
    {
      read: async () => saved,
      save: async (value) => {
        saved = value;
      },
    },
    { id: "local", label: "Local cluster", verify: async () => {} },
    {
      id: "remote",
      label: "App cluster",
      verify: async () => {
        if (!reachable)
          throw new DeploymentTargetError("Check the remote registry account.");
      },
    },
  );
  await targetController(app, { caller: "fixture-settings", targets });
  const configure = (sub: string, activate: boolean) =>
    app.inject({
      url: "/app-deployment",
      method: "POST",
      headers: { authorization: "Bearer " + sub },
      payload: { id: "remote", activate },
    });
  assert.equal((await configure("fixture-app", true)).statusCode, 403);
  assert.equal(
    (await configure("fixture-settings", false)).json().selected,
    "local",
  );
  reachable = false;
  const failed = (await configure("fixture-settings", true)).json();
  assert.deepEqual(failed, {
    selected: "local",
    remote: { id: "remote", label: "App cluster" },
    problem: "Check the remote registry account.",
  });
  reachable = true;
  assert.equal(
    (await configure("fixture-settings", true)).json().selected,
    "remote",
  );
  assert.equal(saved, "remote");
});
