import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { requireAuthentication } from "@everything/security/fastify";
import { errorHandler } from "@everything/errors/fastify";
import { SessionCookie } from "../../session/handler/session-cookie.js";
import { strictRequestValidation } from "../../http/config/request-validation.js";
import { appDeploymentController } from "../controller/app-deployment-controller.js";

test("only a same-origin human owner session can test or select the installation target", async (t) => {
  const app = Fastify({ ajv: strictRequestValidation });
  t.after(() => app.close());
  app.setErrorHandler(errorHandler);
  const origin = "https://home.invalid";
  const cookie = new SessionCookie(origin);
  requireAuthentication(
    app,
    { verify: async (token) => ({ subject: token }) },
    async (req) =>
      req.headers.cookie === "fixture=owner" ? "owner" : "another",
  );
  let calls = 0;
  await appDeploymentController(
    app,
    {
      owner: "owner",
      settings: async () => {
        calls++;
        return {
          selected: "local",
          remote: { id: "test", label: "App cluster" },
          forbidden: "internal-only",
        };
      },
    },
    (request) => cookie.requireSignedInUser(request),
  );
  const post = (headers: Record<string, string>, payload: object) =>
    app.inject({
      method: "POST",
      url: "/settings/app-deployment",
      headers,
      payload,
    });
  const change = { id: "test", activate: true };
  for (const headers of [
    { origin, authorization: "Bearer owner" },
    { origin, cookie: "fixture=another" },
    { origin: "https://apps.invalid", cookie: "fixture=owner" },
  ])
    assert.equal(
      (await post(headers as Record<string, string>, change)).statusCode,
      403,
    );
  const headers = { origin, cookie: "fixture=owner" };
  assert.equal(
    (await post(headers, { ...change, token: "synthetic" })).statusCode,
    400,
  );
  assert.equal(calls, 0);
  assert.equal((await post(headers, {})).json().canConfigure, true);
  const result = await post(headers, change);
  assert.equal(result.statusCode, 200);
  assert.doesNotMatch(result.body, /internal-only/);
  assert.equal(calls, 2);
});
