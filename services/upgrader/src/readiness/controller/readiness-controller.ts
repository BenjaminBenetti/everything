import type { FastifyInstance } from "fastify";
import { Type } from "typebox";
import type { ReleaseReadiness } from "../interface/release-readiness.js";

/** The only answer: whether the release is committed, and nothing about its history. */
const readinessResponse = Type.Object(
  { committed: Type.Boolean() },
  { additionalProperties: false },
);

/**
 * The header naming the asker's own chart, `<name>-<version>` as Helm records it. It selects nothing:
 * an answer can only be true when it is exactly the upgrader's own chart.
 */
export const releaseChartHeader = "x-everything-chart";

/**
 * Register `GET /release-readiness`; the caller's identity is checked by the enclosing scope. Its only
 * input is the asker's chart, which is compared, never used: the release, namespace, and expected
 * chart come from the upgrader's own configuration.
 */
export async function readinessController(
  app: FastifyInstance,
  readiness: ReleaseReadiness,
): Promise<void> {
  app.get(
    "/release-readiness",
    { schema: { response: { 200: readinessResponse } } },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const chart = request.headers[releaseChartHeader];
      return {
        committed:
          typeof chart === "string" && (await readiness.committed(chart)),
      };
    },
  );
}
