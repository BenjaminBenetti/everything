import { ApplicationError } from "@everything/errors";

/** New agent work is refused while the process drains for shutdown. */
export class ServiceShuttingDownError extends ApplicationError {
  /** Report that the service is no longer accepting work. */
  constructor() {
    super(503, "SHUTTING_DOWN", "The service is shutting down.");
  }
}

/** A message needs words or at least one attached file. */
export class EmptyMessageError extends ApplicationError {
  /** Ask for something to send. */
  constructor() {
    super(400, "MESSAGE_EMPTY", "Write a message or attach a file to send.");
  }
}

/** An app cannot reset any thread without the current deployment's explicit approval. */
export class AppThreadResetForbiddenError extends ApplicationError {
  /** Explain how to request access without revealing whether the target exists. */
  constructor() {
    super(
      403,
      "APP_THREAD_RESET_FORBIDDEN",
      "Deploy the app with everything-api and teammate-thread-reset. Ask the owner to allow Reset teammate threads for this release in Apps. Use the running app’s current backend credentials.",
    );
  }
}

/** Reset never stops a turn, discards queued work, or interrupts a monitor. */
export class ConversationBusyError extends ApplicationError {
  /** Ask the owner to retry when the teammate is idle. */
  constructor() {
    super(
      409,
      "CONVERSATION_BUSY",
      "This teammate still has work in progress. Wait for it to finish, then try again.",
    );
  }
}

/** Another client may have sent or received a message since the owner chose Reset. */
export class ConversationChangedError extends ApplicationError {
  /** Require a new confirmation before clearing a different history. */
  constructor() {
    super(
      409,
      "CONVERSATION_CHANGED",
      "The main thread changed. Review the latest messages before resetting it.",
    );
  }
}
