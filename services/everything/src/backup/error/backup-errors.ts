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

export class BackupSpaceRequired extends ApplicationError {
  constructor() {
    super(
      507,
      "BACKUP_SPACE_REQUIRED",
      "Free space in the installation’s backup staging area and try again.",
    );
  }
}
