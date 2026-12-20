import { ApplicationError } from "@everything/errors";

/** Missing, inaccessible, unsafe and unsupported images have the same public response. */
export class WorkspaceImageContentError extends ApplicationError {
  /** Never expose a server path or whether another teammate owns a file. */
  constructor() {
    super(404, "WORKSPACE_IMAGE_UNAVAILABLE", "This image is unavailable.");
  }
}

/** A full queue or an expired wait prevented the image read from starting. */
export class WorkspaceImageBusyError extends ApplicationError {
  /** Give callers a retryable response without disclosing the requested path. */
  constructor() {
    super(
      503,
      "WORKSPACE_IMAGE_BUSY",
      "The image service is busy. Try again in a moment.",
    );
  }
}
