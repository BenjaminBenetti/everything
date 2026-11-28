import type { FastifyInstance } from "fastify";
import { subject } from "@everything/security/fastify";
import type {
  DeploymentTargets,
  TargetDescriptor,
} from "../service/deployment-targets.js";
import { targetRequest, type TargetRequest } from "../schema/target-request.js";
import {
  DeploymentTargetError,
  TargetOperatorRequired,
} from "../error/placement-errors.js";

export interface TargetControllerSettings {
  readonly caller: string;
  readonly targets: Pick<
    DeploymentTargets<TargetDescriptor>,
    "status" | "configure"
  >;
}

/** Only the platform's specifically enrolled service identity can change global placement. */
export async function targetController(
  app: FastifyInstance,
  settings: TargetControllerSettings,
) {
  app.get("/app-deployment", async () => settings.targets.status());
  app.post<{ Body: TargetRequest }>(
    "/app-deployment",
    { schema: { body: targetRequest } },
    async (request) => {
      if (!settings.caller || subject(request) !== settings.caller)
        throw new TargetOperatorRequired();
      try {
        return await settings.targets.configure(
          request.body.id,
          request.body.activate,
        );
      } catch (error) {
        if (!(error instanceof DeploymentTargetError)) throw error;
        return { ...(await settings.targets.status()), problem: error.message };
      }
    },
  );
}
