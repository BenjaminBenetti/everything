import { Type, type Static } from "typebox";

export const targetRequest = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 64 }),
    activate: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type TargetRequest = Static<typeof targetRequest>;
