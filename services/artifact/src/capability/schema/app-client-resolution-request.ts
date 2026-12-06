import { Type, type Static } from "typebox";

/** The verified fields of an app client's token that Everything asks to resolve. */
export const appClientResolutionBody = Type.Object(
  {
    issuer: Type.String({ minLength: 1, maxLength: 2048 }),
    clientId: Type.String({
      pattern:
        "^everything-app-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    }),
    subject: Type.String({ minLength: 1, maxLength: 255 }),
  },
  { additionalProperties: false },
);

/** A validated resolution request. */
export type AppClientResolutionBody = Static<typeof appClientResolutionBody>;
