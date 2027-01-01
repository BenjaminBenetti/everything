import { ApplicationError } from "@everything/errors";

/** Missing, private and user-authored messages all look the same. */
export class ReadbackMissingError extends ApplicationError {
  constructor() {
    super(404, "READBACK_MISSING", "This teammate reply isn’t available.");
  }
}

/** A different device changed the voice, its connection or its action preference. */
export class ReadbackChangedError extends ApplicationError {
  constructor() {
    super(
      409,
      "READBACK_CHANGED",
      "Check this teammate’s voice settings before listening.",
    );
  }
}

/** Only a recent successful preview can authorize a new billing connection. */
export class PreviewRequiredError extends ApplicationError {
  constructor() {
    super(
      409,
      "READBACK_PREVIEW_REQUIRED",
      "Preview this voice before saving it.",
    );
  }
}

/** A voice that disappeared must never be silently replaced by a provider default. */
export class VoiceUnavailableError extends ApplicationError {
  constructor() {
    super(
      422,
      "READBACK_VOICE_UNAVAILABLE",
      "Choose an available voice from the voice list.",
    );
  }
}

/** The selected connection needs the owner's attention independently of text inference. */
export class ReadbackConnectionError extends ApplicationError {
  constructor() {
    super(
      409,
      "READBACK_CONNECTION",
      "Check the selected connection in Model providers.",
    );
  }
}

/** Speech access varies by connection and plan. */
export class SpeechAccessError extends ApplicationError {
  constructor() {
    super(
      403,
      "READBACK_ACCESS",
      "Grok didn’t allow speech on this connection. Check your plan or key permissions.",
    );
  }
}

/** Local admission limits and unresolved provider rate limits share the same notice. */
export class ReadbackLimitError extends ApplicationError {
  constructor() {
    super(
      429,
      "READBACK_LIMIT",
      "Speech reached a limit. Wait before trying again, or check your usage.",
    );
  }
}

/** A provider failure must never expose the request, the credential or a response excerpt. */
export class SpeechUnavailableError extends ApplicationError {
  constructor() {
    super(
      502,
      "READBACK_UNAVAILABLE",
      "Grok couldn’t provide speech. Try again later.",
    );
  }
}

/** Reject an unspeakable request without silently truncating the reply. */
export class ReadbackTextError extends ApplicationError {
  constructor() {
    super(422, "READBACK_TEXT", "This reply couldn’t be prepared for speech.");
  }
}
