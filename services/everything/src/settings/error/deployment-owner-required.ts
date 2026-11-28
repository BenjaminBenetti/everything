import { ApplicationError } from "@everything/errors";

/** Global infrastructure changes belong to the installation's enrolled human operator. */
export class DeploymentOwnerRequired extends ApplicationError {
  constructor() {
    super(
      403,
      "DEPLOYMENT_OWNER_REQUIRED",
      "Only the deployment owner can configure app clusters.",
    );
  }
}
