import type { FastifyInstance } from "fastify";
import { requestActor } from "../../http/handler/actor.js";
import {
  permissionParams,
  threadResetClientBody,
  threadResetPermissionBody,
  type PermissionParams,
  type ThreadResetClientBody,
  type ThreadResetPermissionBody,
} from "../schema/artifact-request.js";
import type { ThreadResetPermission } from "../service/thread-reset-permission.js";

/** The owner and app come from Everything's authenticated request, never from an app callback. */
const path = "/owners/:ownerId/artifacts/:artifactId/thread-reset";

/** Serve only Everything's own service client. Neither operation needs the target teammate's ID. */
export async function threadResetPermissionController(
  app: FastifyInstance,
  permission: Pick<ThreadResetPermission, "change" | "allowed">,
): Promise<void> {
  app.put<{ Params: PermissionParams; Body: ThreadResetPermissionBody }>(
    path,
    { schema: { params: permissionParams, body: threadResetPermissionBody } },
    async (request, reply) => {
      await permission.change(
        request.params,
        requestActor(request),
        request.body,
      );
      return reply.code(204).send();
    },
  );

  app.post<{ Params: PermissionParams; Body: ThreadResetClientBody }>(
    `${path}/check`,
    { schema: { params: permissionParams, body: threadResetClientBody } },
    async (request, reply) => {
      const allowed = await permission.allowed(request.params, request.body);
      return reply.header("Cache-Control", "no-store").send({ allowed });
    },
  );
}
