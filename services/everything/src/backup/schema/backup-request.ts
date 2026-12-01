import { Type, type Static } from "typebox";
import { backupLimits } from "@everything/settings-contracts/backup";
import { signInBody } from "../../session/schema/session-request.js";

const recoveryKey = Type.String({
  minLength: backupLimits.recoveryKeyLength,
  maxLength: backupLimits.recoveryKeyLength,
  pattern: "^[A-Za-z0-9_-]{43}$",
});
const exact = { additionalProperties: false };

/** Reauthenticate against the destination's identity provider for each sensitive decision. */
export const exportBody = Type.Object(
  { ...signInBody.properties, recoveryKey },
  exact,
);
export const importBody = Type.Object(
  {
    ...signInBody.properties,
    recoveryKey,
    size: Type.Integer({ minimum: 1, maximum: backupLimits.archiveBytes }),
  },
  exact,
);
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
