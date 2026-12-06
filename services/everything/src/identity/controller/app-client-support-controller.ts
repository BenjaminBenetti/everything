import type { FastifyInstance } from "fastify";
import {
  scopedAppClientProtocol,
  type ScopedAppClientSupport,
} from "@everything/artifact-contracts/everything-api";

/**
 * Tell the artifact service, inside the cluster, which scoped app client protocol this version
 * accepts and backs up, before it gives any app one. The answer is a constant of the running image:
 * no data, identity, or action. The path is under /internal, which no Ingress routes.
 */
export async function appClientSupportController(
  app: FastifyInstance,
): Promise<void> {
  app.get("/internal/app-clients", async (_request, reply) =>
    reply.header("Cache-Control", "no-store").send({
      scopedAppClients: scopedAppClientProtocol,
    } satisfies ScopedAppClientSupport),
  );
}
