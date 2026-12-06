import type { FastifyInstance } from "fastify";
import { timingSafeEqual } from "node:crypto";
import type { ReleaseCommitment } from "../../capability/interface/app-api-readiness.js";

/** The release backup identity's view of whether a restore may adopt the app API client table. */
export interface AdoptionEndpoint {
  token: string;
  release: ReleaseCommitment;
}

/**
 * Tell the backup catalog owner, which holds no service account token, whether this installation's
 * release is committed, so a restore adopts the app API client table only then. The answer is one
 * constant boolean: no release, chart, or history details.
 */
export async function appApiAdoptionController(
  app: FastifyInstance,
  endpoint: AdoptionEndpoint,
) {
  const expected = Buffer.from("Bearer " + endpoint.token);
  app.addHook("onRequest", async (req, reply) => {
    const raw = Buffer.from(req.headers.authorization ?? "");
    if (raw.length !== expected.length || !timingSafeEqual(raw, expected))
      return reply.code(403).send();
  });
  app.post("/commitment", async (_req, reply) =>
    reply
      .header("Cache-Control", "no-store")
      .send({ committed: await endpoint.release.committed() }),
  );
}
