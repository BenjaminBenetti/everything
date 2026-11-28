import { Type, type Static } from "typebox";

/** An empty object reads status. The complete pair tests or activates a target. */
export const appDeploymentRequest = Type.Union([
  Type.Object({}, { additionalProperties: false }),
  Type.Object(
    {
      id: Type.String({ minLength: 1, maxLength: 64 }),
      activate: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
]);
export type AppDeploymentRequest = Static<typeof appDeploymentRequest>;

/** Allowlist every field leaving the control plane. */
export const appDeploymentResponse = Type.Object({
  selected: Type.String(),
  remote: Type.Union([
    Type.Null(),
    Type.Object({ id: Type.String(), label: Type.String() }),
  ]),
  canConfigure: Type.Boolean(),
  problem: Type.Optional(Type.String()),
});
