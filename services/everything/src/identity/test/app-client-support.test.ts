import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import Fastify from "fastify";
import { parse } from "yaml";
import { scopedAppClientProtocol } from "@everything/artifact-contracts/everything-api";
import { appClientSupportController } from "../controller/app-client-support-controller.js";

test("the support route answers a constant, uncached protocol version and nothing else", async () => {
  const app = Fastify();
  await appClientSupportController(app);
  try {
    const response = await app.inject({
      method: "GET",
      url: "/internal/app-clients",
    });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { scopedAppClients: 1 });
    assert.equal(scopedAppClientProtocol, 1);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.match(
      String(response.headers["content-type"]),
      /^application\/json/,
    );
    // No credential is needed or read, and no other method or path is served.
    const signed = await app.inject({
      method: "GET",
      url: "/internal/app-clients",
      headers: { authorization: "Bearer anything" },
    });
    assert.deepEqual(signed.json(), { scopedAppClients: 1 });
    for (const [method, url] of [
      ["POST", "/internal/app-clients"],
      ["DELETE", "/internal/app-clients"],
      ["GET", "/internal/app-clients/resolution"],
      ["GET", "/internal"],
    ] as const)
      assert.equal(
        (await app.inject({ method, url })).statusCode,
        404,
        `${method} ${url}`,
      );
  } finally {
    await app.close();
  }
});

/** Every Ingress path of a service's spec, which may be one spec or a list of them. */
function ingressPaths(ingress: unknown): string[] {
  const specs = Array.isArray(ingress) ? ingress : ingress ? [ingress] : [];
  return specs.flatMap((spec: { paths?: unknown }) =>
    Array.isArray(spec.paths) ? spec.paths.map(String) : [],
  );
}

test("no Ingress path of the chart's Everything service reaches /internal", async () => {
  const chart = new URL("../../../../../deployment/helm/", import.meta.url);
  const paths: string[] = [];
  for (const file of ["values.yaml", "values.prod.yaml"]) {
    const values = parse(await readFile(new URL(file, chart), "utf8")) as {
      services?: Record<string, { ingress?: unknown }>;
    };
    paths.push(...ingressPaths(values.services?.everything?.ingress));
  }
  // The chart's own paths, which every Ingress renders with pathType Prefix.
  assert.deepEqual(paths, ["/v1", "/health"]);
  assert.match(
    await readFile(new URL("templates/ingress.yaml", chart), "utf8"),
    /pathType: Prefix/,
  );
  for (const path of paths) {
    const prefix = path.endsWith("/") ? path : `${path}/`;
    assert.equal(
      "/internal/app-clients" === path ||
        "/internal/app-clients".startsWith(prefix) ||
        path === "/",
      false,
      path,
    );
  }
});
