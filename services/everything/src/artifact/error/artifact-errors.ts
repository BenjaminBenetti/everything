import { ApplicationError } from "@everything/errors";

/** The teammate needs to correct the app's requested capabilities. */
export class InvalidAppCapabilitiesError extends ApplicationError {
  /** Explain which part of the list to change. */
  constructor(problem: string) {
    super(400, "INVALID_APP_CAPABILITIES", problem);
  }
}

/** A teammate supplied invalid memory settings before the app was deployed. */
export class InvalidAppMemoryError extends ApplicationError {
  /** Tell the teammate which setting to change. */
  constructor(problem: string) {
    super(400, "INVALID_APP_MEMORY", problem);
  }
}

/** The teammate's CPU settings conflict or fall outside the supported range. */
export class InvalidAppCpuError extends ApplicationError {
  /** Tell the teammate which setting to change. */
  constructor(problem: string) {
    super(400, "INVALID_APP_CPU", problem);
  }
}

/** The app service answered with a failure; its message is written for teammates and users. */
export class ArtifactRequestFailure extends Error {
  /** Keep the app service's status and code for callers that map them. */
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ArtifactRequestFailure";
  }
}

/** The requested app does not exist or is not the caller's. */
export class ArtifactNotFoundError extends ApplicationError {
  /** Report the app as absent. */
  constructor() {
    super(404, "ARTIFACT_NOT_FOUND", "App not found.");
  }
}

/** The app service could not be reached or failed. */
export class ArtifactServiceUnavailableError extends ApplicationError {
  /** Ask the user to try again later. */
  constructor() {
    super(
      503,
      "ARTIFACTS_UNAVAILABLE",
      "Apps are unavailable right now. Try again in a moment.",
    );
  }
}

/** The app has no API key to show: the capability is off, or its key is still being set up. */
export class AppApiKeyUnavailableError extends ApplicationError {
  /** Explain how an app gets a key. */
  constructor() {
    super(
      409,
      "APP_API_KEY_UNAVAILABLE",
      "This app doesn’t have an API key right now. A teammate can turn on its API Key capability when deploying it. If it’s on, try again in a moment.",
    );
  }
}

/** The app's current state does not allow the requested manual action. */
export class AppActionConflictError extends ApplicationError {
  /** Ask the user to refresh before retrying a lifecycle action. */
  constructor() {
    super(
      409,
      "APP_ACTION_CONFLICT",
      "The app can’t do that in its current state. Refresh its status and try again.",
    );
  }
}

/** The app no longer has the permission request the owner saw. */
export class ThreadResetRequestChangedError extends ApplicationError {
  /** A newer deployment always needs its own decision. */
  constructor() {
    super(
      409,
      "THREAD_RESET_REQUEST_CHANGED",
      "This app’s request changed. Review the current release in Apps.",
    );
  }
}
