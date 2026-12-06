import { ApplicationError } from "@everything/errors";

/** What a new app's Everything API access is still waiting for. */
export type AppApiReadiness =
  /** This installation's upgrade hasn't finished, so new kinds of access aren't given out yet. */
  | "release"
  /** Everything doesn't yet run a version that accepts the new kind of access. */
  | "reader"
  /** Keycloak's backup provider doesn't yet run a version that saves the new kind of access. */
  | "backup"
  /** Keycloak's `everything-app-api` client scope is missing or isn't the one Everything installs. */
  | "scope"
  /** An administrator is reverting scoped app clients, which holds every change to them. */
  | "revert";

/** What each readiness gap means to the person who asked, and what happens next. */
const waiting: Record<AppApiReadiness, string> = {
  release:
    "This installation is still finishing an upgrade, so new apps can't get Everything API access yet. Everything sets it up automatically once the upgrade has finished; try again in a few minutes.",
  reader:
    "Everything doesn't run a version that accepts this app's API access yet, so it isn't set up. Everything sets it up automatically once it does; try again in a few minutes.",
  backup:
    "Keycloak doesn't run a version that can back up this app's API access yet, so it isn't set up. Everything sets it up automatically once it does; try again in a few minutes.",
  scope:
    "Keycloak's everything-app-api client scope is missing or was changed, so new apps can't get Everything API access. Restarting Keycloak recreates it when it's missing; an administrator needs to restore or delete a changed one. Apps that already have access keep it.",
  revert:
    "An administrator is reverting apps' Everything API clients before a rollback, so this app's Everything API access can't be changed now and nothing was changed. Try again once the rollback has finished, or ask the administrator to stop the revert.",
};

/** A new app's Everything API access can't be set up yet; nothing was changed for this app. */
export class AppApiNotReadyError extends ApplicationError {
  /** Say what the installation is waiting for; the reason names no identifiers or secrets. */
  constructor(readonly reason: AppApiReadiness) {
    super(503, "APP_API_NOT_READY", waiting[reason]);
  }
}

/** Another Keycloak client already has this app's client ID; it is never adopted. */
export class AppApiClientConflictError extends ApplicationError {
  /** Ask an administrator to remove the other client. */
  constructor() {
    super(
      409,
      "APP_API_CLIENT_CONFLICT",
      "Keycloak already has a client with this app's client ID that Everything didn't create for it, so the app's Everything API access wasn't set up. An administrator needs to delete that client in Keycloak.",
    );
  }
}

/**
 * The app's Keycloak client no longer has the identity, settings, scopes, or claims Everything gave
 * it, so its secret is not handed out. Turning the app's Everything API off and on replaces it.
 */
export class AppApiClientChangedError extends ApplicationError {
  /** Explain how to replace the client. */
  constructor() {
    super(
      409,
      "APP_API_CLIENT_CHANGED",
      "This app's Keycloak client was changed outside Everything, so its Everything API access wasn't set up. Turn the app's Everything API off and on again to replace it.",
    );
  }
}

/** Keycloak refused an app client request; only its HTTP status is kept. */
export class AppApiProviderRefusedError extends ApplicationError {
  /** Keep the status, never Keycloak's response body. */
  constructor(readonly providerStatus: number) {
    super(
      502,
      "APP_API_PROVIDER_REFUSED",
      `Keycloak refused to set up this app's Everything API access (${providerStatus}). An administrator can check the app provisioner's access in Keycloak; apps that already have access keep it.`,
    );
  }
}

/** The app is being deleted, so its Everything API access is not set up again. */
export class AppApiClientDeletingError extends ApplicationError {
  /** Ask for the deletion to be finished instead. */
  constructor() {
    super(
      409,
      "APP_BEING_DELETED",
      "This app is being deleted, so it can't get Everything API access again. Delete it again to finish.",
    );
  }
}

/** No active app client matches the token; unknown, inactive, and withdrawn clients look the same. */
export class AppClientUnknownError extends ApplicationError {
  /** Say only that the client is not accepted. */
  constructor() {
    super(404, "APP_CLIENT_UNKNOWN", "This app client isn't accepted.");
  }
}
