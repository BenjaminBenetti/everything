import type { FastifyInstance } from "fastify";
import { AppClientUnknownError } from "../error/app-api-client-errors.js";
import type { AppClientResolutions } from "../interface/app-api-client-binding-repository.js";
import {
  appClientResolutionBody,
  type AppClientResolutionBody,
} from "../schema/app-client-resolution-request.js";

/**
 * Register the internal endpoint through which Everything learns which app and owner a scoped app
 * client's verified token acts for. The caller names no owner; unknown, inactive, and withdrawn
 * clients look the same.
 */
export async function appClientResolutionController(
  app: FastifyInstance,
  resolutions: AppClientResolutions,
): Promise<void> {
  app.post<{ Body: AppClientResolutionBody }>(
    "/app-clients/resolution",
    { schema: { body: appClientResolutionBody } },
    async (request, reply) => {
      const resolution = await resolutions.resolve(request.body);
      if (!resolution) throw new AppClientUnknownError();
      return reply
        .header("Cache-Control", "no-store")
        .send({ ownerId: resolution.ownerId, appId: resolution.appId });
    },
  );
}
