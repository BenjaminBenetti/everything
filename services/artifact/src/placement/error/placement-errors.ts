import { ApplicationError } from "@everything/errors";

/** A bounded diagnostic; upstream messages and credentials must stay out of responses. */
export class DeploymentTargetError extends ApplicationError {
  constructor(message: string) {
    super(503, "APP_TARGET_UNAVAILABLE", message);
  }
}

/** A release requires an explicit rebuild or a migration step before it can proceed. */
export class PlacementConflictError extends ApplicationError {
  constructor(message: string) {
    super(409, "APP_TARGET_CONFLICT", message);
  }
}

/** The internal caller must be the enrolled Settings service. */
export class TargetOperatorRequired extends ApplicationError {
  constructor() {
    super(
      403,
      "APP_TARGET_OPERATOR_REQUIRED",
      "Configure the installation’s app deployment operator.",
    );
  }
}
