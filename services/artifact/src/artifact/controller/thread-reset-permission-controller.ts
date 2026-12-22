import type { FastifyInstance } from "fastify";
import {
  permissionParams,
  threadResetClientBody,
  type PermissionParams,
  type ThreadResetClientBody,
} from "../schema/artifact-request.js";
import type { ThreadResetPermission } from "../service/thread-reset-permission.js";

/** Only Everything's own service client may check a verified app backend. */
export async function threadResetPermissionController(
  app: FastifyInstance,
  permission: Pick<ThreadResetPermission, "allowed">,
): Promise<void> {
  app.post<{ Params: PermissionParams; Body: ThreadResetClientBody }>(
    "/owners/:ownerId/artifacts/:artifactId/thread-reset/check",
    { schema: { params: permissionParams, body: threadResetClientBody } },
    async (request, reply) => {
      const allowed = await permission.allowed(request.params, request.body);
      return reply.header("Cache-Control", "no-store").send({ allowed });
    },
  );
}
