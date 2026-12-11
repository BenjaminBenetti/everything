import { ApplicationError } from "@everything/errors";

/** Access is tied to one explicitly designated local human and their browser session. */
export class BackupOperatorRequired extends ApplicationError {
  constructor() {
    super(
      403,
      "BACKUP_OPERATOR_REQUIRED",
      "Sign in as the backup operator for this installation.",
    );
  }
}

/** A projectable, recoverable snapshot is a deployment capability. */
export class BackupUnavailable extends ApplicationError {
  constructor() {
    super(
      503,
      "BACKUP_UNAVAILABLE",
      "Backup storage is unavailable. Check the installation’s backup configuration.",
    );
  }
}

export class BackupStateChanged extends ApplicationError {
  constructor() {
    super(
      409,
      "BACKUP_STATE_CHANGED",
      "Refresh the backup status before continuing.",
    );
  }
}

/** The shared password rules, checked after Unicode NFC normalization. */
export class BackupPasswordRejected extends ApplicationError {
  constructor() {
    super(
      400,
      "BACKUP_PASSWORD_INVALID",
      "Use a backup password of 12 to 256 characters without line breaks or other control characters.",
    );
  }
}

/** A portable file must not become an offline guessing target for the operator's sign-in. */
export class BackupPasswordReused extends ApplicationError {
  constructor() {
    super(
      400,
      "BACKUP_PASSWORD_REUSED",
      "Choose a backup password that’s different from your sign-in password.",
    );
  }
}

/** The helper refused a request the gateway accepted, for example during a mixed-version upgrade. */
export class BackupRequestRejected extends ApplicationError {
  constructor() {
    super(
      400,
      "BACKUP_REQUEST_REJECTED",
      "This installation’s backup service didn’t accept the request. Reload Settings and try again after any upgrade finishes.",
    );
  }
}

export class BackupSpaceRequired extends ApplicationError {
  constructor() {
    super(
      507,
      "BACKUP_SPACE_REQUIRED",
      "Free space in the installation’s backup staging area and try again.",
    );
  }
}
