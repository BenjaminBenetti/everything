import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AppDeploymentSettings } from "@everything/settings-contracts";
import { subject } from "@everything/security/fastify";
import { DeploymentOwnerRequired } from "../error/deployment-owner-required.js";
import {
  appDeploymentRequest,
  appDeploymentResponse,
  type AppDeploymentRequest,
} from "../schema/app-deployment-request.js";

export interface AppDeploymentControl {
  readonly owner: string;
  settings(change?: {
    id: string;
    activate: boolean;
  }): Promise<Omit<AppDeploymentSettings, "canConfigure">>;
}

/** The browser session establishes human identity. Only the installer-named subject can select a cluster. */
export async function appDeploymentController(
  app: FastifyInstance,
  control: AppDeploymentControl,
  human: (request: FastifyRequest) => void,
) {
  app.post<{ Body: AppDeploymentRequest }>(
    "/settings/app-deployment",
    {
      schema: {
        body: appDeploymentRequest,
        response: { 200: appDeploymentResponse },
      },
    },
    async (request) => {
      human(request);
      const canConfigure =
        !!control.owner && subject(request) === control.owner;
      if ("id" in request.body && !canConfigure)
        throw new DeploymentOwnerRequired();
      return {
        ...(await control.settings(
          "id" in request.body ? request.body : undefined,
        )),
        canConfigure,
      };
    },
  );
}
