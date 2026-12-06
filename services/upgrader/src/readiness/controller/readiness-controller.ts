import type { FastifyInstance } from "fastify";
import { Type } from "typebox";
import type { ReleaseReadiness } from "../interface/release-readiness.js";

/** The only answer: whether the release is committed, and nothing about its history. */
const readinessResponse = Type.Object(
  { committed: Type.Boolean() },
  { additionalProperties: false },
);

/**
 * Register `GET /release-readiness`; the caller's identity is checked by the enclosing scope. It takes
 * no input: the release, namespace, and expected chart come from the upgrader's own configuration.
 */
export async function readinessController(
  app: FastifyInstance,
  readiness: ReleaseReadiness,
): Promise<void> {
  app.get(
    "/release-readiness",
    { schema: { response: { 200: readinessResponse } } },
    async (_request, reply) => {
      reply.header("cache-control", "no-store");
      return { committed: await readiness.committed() };
    },
  );
}
