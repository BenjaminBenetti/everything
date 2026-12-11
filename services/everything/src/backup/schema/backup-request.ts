import { Type, type Static } from "typebox";
import {
  backupLimits,
  recoveryKeyPattern,
} from "@everything/settings-contracts/backup";
import { signInBody } from "../../session/schema/session-request.js";

const recoveryKey = Type.String({
  minLength: backupLimits.recoveryKeyLength,
  maxLength: backupLimits.recoveryKeyLength,
  pattern: recoveryKeyPattern,
});
/** Bounded raw input. The controller normalizes it and applies the shared password rules. */
const backupPassword = Type.String({
  minLength: 1,
  maxLength: backupLimits.passwordInputCharacters,
});
const size = Type.Integer({ minimum: 1, maximum: backupLimits.archiveBytes });
const exact = { additionalProperties: false };

/** Reauthenticate against the destination's identity provider for each sensitive decision. The
 * operator's sign-in (`username`, `password`) is separate from the archive's one credential:
 * `recoveryKey` (format 1) or `backupPassword` (format 2), chosen by field and never by shape. */
export const exportBody = Type.Union([
  Type.Object({ ...signInBody.properties, recoveryKey }, exact),
  Type.Object({ ...signInBody.properties, backupPassword }, exact),
]);
export const importBody = Type.Union([
  Type.Object({ ...signInBody.properties, recoveryKey, size }, exact),
  Type.Object({ ...signInBody.properties, backupPassword, size }, exact),
]);
export const replaceBody = Type.Object(
  {
    ...signInBody.properties,
    confirmation: Type.String({ pattern: "^[a-f0-9]{48}$" }),
    phrase: Type.Literal("REPLACE"),
  },
  exact,
);
export const partQuery = Type.Object(
  { offset: Type.String({ pattern: "^(0|[1-9][0-9]{0,10})$" }) },
  exact,
);
export type ExportBody = Static<typeof exportBody>;
export type ImportBody = Static<typeof importBody>;
export type ReplaceBody = Static<typeof replaceBody>;
export type PartQuery = Static<typeof partQuery>;
