import {
  backupLimits,
  backupPasswordLength,
  backupPasswordProblem,
  isRecoveryKey,
  normalizeBackupPassword,
  type BackupProtection,
  type backupFileFormat,
} from "@everything/settings-contracts/backup";

/** What the file input has learned about the chosen file. */
export type BackupFileState =
  ReturnType<typeof backupFileFormat> | "reading" | "unreadable" | "too-large";

/** The archive credential being typed. It lives only in this form and is cleared after use. */
export interface CredentialDraft {
  protection: BackupProtection;
  password: string;
  confirmation: string;
  key: string;
  saved: boolean;
  reveal: boolean;
}

export function emptyDraft(
  protection: BackupProtection = "password",
): CredentialDraft {
  return {
    protection,
    password: "",
    confirmation: "",
    key: "",
    saved: false,
    reveal: false,
  };
}

const { passwordMinCharacters: min, passwordMaxCharacters: max } = backupLimits;

/** What a recovery key still needs. Only a canonical key decodes, so a final character that
 * can't end a 256-bit key is named rather than left to fail after upload. */
function keyNeed(key: string, what: string): string | undefined {
  if (isRecoveryKey(key)) return undefined;
  return /^[A-Za-z0-9_-]{43}$/.test(key)
    ? `${what} exactly as saved (its last character doesn’t fit a valid key)`
    : `${what} of 43 characters`;
}

export const passwordGuidance = `Choose something you’ll remember, such as a few unrelated words. Use ${min} to ${max} characters. Spaces, capitals and letters from any language are kept exactly as typed.`;

/** Plain-text feedback on a backup password as typed. Empty until something is entered. */
export function passwordStatus(password: string): string {
  if (!password) return "";
  const normalized = normalizeBackupPassword(password);
  const characters = backupPasswordLength(normalized);
  switch (backupPasswordProblem(normalized)) {
    case "short":
      return `Use at least ${min} characters (${characters} so far).`;
    case "long":
      return `Use at most ${max} characters (${characters} so far).`;
    case "control":
      return "Remove line breaks, tabs and other control characters.";
    case "malformed":
      return "This contains a character that can’t be saved. Retype the password.";
  }
  return /^\s|\s$/u.test(password)
    ? `${characters} characters. It starts or ends with a space, which is part of the password.`
    : `${characters} characters.`;
}

/** Compares the forms that will be sent, so equivalent Unicode input matches. */
export function confirmationStatus(
  password: string,
  confirmation: string,
): string {
  if (!confirmation) return "";
  return normalizeBackupPassword(password) ===
    normalizeBackupPassword(confirmation)
    ? "The passwords match."
    : "The passwords don’t match yet.";
}

function passwordUsable(password: string) {
  return (
    !!password && !backupPasswordProblem(normalizeBackupPassword(password))
  );
}

/** What an export still needs, as short phrases shown before the button. */
export function missingForExport(
  draft: CredentialDraft,
  operatorPassword: string,
): string[] {
  const missing: string[] = [];
  if (draft.protection === "recovery-key") {
    const need = keyNeed(draft.key, "a recovery key");
    if (need) missing.push(need);
    if (!draft.saved) missing.push("confirmation that you saved the key");
    return missing;
  }
  if (!passwordUsable(draft.password))
    missing.push(`a backup password of ${min} to ${max} characters`);
  else if (
    normalizeBackupPassword(draft.password) !==
    normalizeBackupPassword(draft.confirmation)
  )
    missing.push("the same backup password again");
  else if (
    normalizeBackupPassword(draft.password) ===
    normalizeBackupPassword(operatorPassword)
  )
    missing.push("a backup password different from your sign-in password");
  if (!draft.saved)
    missing.push("your acknowledgement that restoring needs this password");
  return missing;
}

/** What an import still needs. The file decides which credential is asked for. */
export function missingForImport(
  draft: CredentialDraft,
  file: BackupFileState | undefined,
): string[] {
  if (!file) return ["a backup file"];
  if (file === "reading") return ["a moment to read the backup file"];
  if (file === "too-large") return ["a backup file of up to 64 GiB"];
  if (file !== "password" && file !== "recovery-key")
    return ["a backup file this installation can read"];
  const need =
    file === "recovery-key"
      ? keyNeed(draft.key, "the file’s recovery key")
      : "";
  if (need) return [need];
  if (file === "password" && !passwordUsable(draft.password))
    return [`the file’s backup password (${min} to ${max} characters)`];
  return [];
}

/** Joins missing items into one sentence. */
export function stillNeeded(items: string[]): string {
  if (!items.length) return "";
  const last = items.at(-1)!;
  const list =
    items.length === 1 ? last : items.slice(0, -1).join(", ") + " and " + last;
  return "Still needed: " + list + ".";
}

/** The archive credential sent with the request: exactly one field, never guessed from its shape. */
export function credentialBody(
  draft: CredentialDraft,
): { backupPassword: string } | { recoveryKey: string } {
  return draft.protection === "password"
    ? { backupPassword: normalizeBackupPassword(draft.password) }
    : { recoveryKey: draft.key };
}

/** Explains the chosen file in terms of what the operator needs to enter. */
export function fileMessage(file: BackupFileState): string {
  switch (file) {
    case "reading":
      return "Reading the backup file…";
    case "password":
      return "This backup is protected with a backup password. Enter the password chosen when it was saved.";
    case "recovery-key":
      return "This backup is protected with a recovery key. Enter the 43-character key saved with it.";
    case "newer":
      return "This file comes from a newer version of Everything. Upgrade this installation, then restore it.";
    case "unreadable":
      return "The browser couldn’t read this file. Choose it again.";
    case "too-large":
      return "This file is larger than the 64 GiB backup limit. Choose the .evb file downloaded from Settings.";
    case "unrecognized":
      return "This isn’t an Everything backup file. Choose the .evb file downloaded from Settings.";
  }
}
