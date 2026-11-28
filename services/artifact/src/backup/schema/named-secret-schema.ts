import { Type } from "typebox";
import { backupUuid } from "../model/secret-address.js";
const id = Type.String({ pattern: backupUuid.source });
const address = Type.Union([
  Type.Object(
    { kind: Type.Literal("webhook"), app: id },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("grant"),
      app: id,
      credential: id,
      version: Type.Integer({ minimum: 1, maximum: 2147483647 }),
    },
    { additionalProperties: false },
  ),
]);
export const readSecret = Type.Object(
  { address },
  { additionalProperties: false },
);
export const replaceSecret = Type.Object(
  {
    address,
    previous: Type.Union([
      Type.Null(),
      Type.Object(
        {
          uid: Type.String({ maxLength: 128, minLength: 1 }),
          version: Type.String({ maxLength: 128, minLength: 1 }),
        },
        { additionalProperties: false },
      ),
    ]),
    sealed: Type.Union([
      Type.Null(),
      Type.String({ minLength: 1, maxLength: 700000 }),
    ]),
  },
  { additionalProperties: false },
);
