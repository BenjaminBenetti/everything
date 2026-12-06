import { Type } from "typebox";
import { providerIds } from "@everything/provider-contracts";
import {
  effortSources,
  inferenceEfforts,
  inferenceSpeeds,
} from "@everything/provider-contracts/inference";

const nullableText = Type.Union([Type.String(), Type.Null()]);
const effort = Type.Union(inferenceEfforts.map((value) => Type.Literal(value)));
const effortSource = Type.Union(
  effortSources.map((value) => Type.Literal(value)),
);
const speed = Type.Union(inferenceSpeeds.map((value) => Type.Literal(value)));

/** Public connection state never includes stored provider credentials. */
export const providerResponse = Type.Object({
  provider: Type.Union(providerIds.map((id) => Type.Literal(id))),
  configured: Type.Boolean(),
  status: Type.Union(
    ["disconnected", "unverified", "verified", "error"].map((value) =>
      Type.Literal(value),
    ),
  ),
  baseUrl: nullableText,
  model: nullableText,
  account: nullableText,
  verifiedAt: nullableText,
  lastCheckedAt: nullableText,
  message: nullableText,
});

/** Supported provider connections for the authenticated owner. */
export const providerListResponse = Type.Object({
  providers: Type.Array(providerResponse),
});

/** Connection revocation status, without upstream response details. */
export const providerDisconnectionResponse = Type.Object({
  message: nullableText,
});

/** A browser authorization link and its expiry; tokens remain private. */
export const providerAuthorizationResponse = Type.Object({
  url: Type.String(),
  redirectUri: Type.String(),
  expiresAt: Type.String(),
});

/** A device sign-in code, where to approve it, and how often to check; tokens remain private. */
export const providerDeviceAuthorizationResponse = Type.Object({
  userCode: Type.String(),
  verificationUri: Type.String(),
  expiresAt: Type.String(),
  intervalSeconds: Type.Number(),
});

/** One check of a device sign-in: still waiting, or the connection it made. */
export const providerDeviceCompletionResponse = Type.Union([
  Type.Object({
    status: Type.Literal("pending"),
    intervalSeconds: Type.Number(),
  }),
  Type.Object({
    status: Type.Literal("complete"),
    connection: providerResponse,
  }),
]);

/** Model, effort, and speed choices available through an active connection. */
export const providerModelsResponse = Type.Object({
  models: Type.Array(
    Type.Object({
      id: Type.String(),
      name: Type.String(),
      efforts: Type.Array(effort),
      defaultEffort: effort,
      effortSource,
      speeds: Type.Array(speed),
      contextWindow: Type.Integer({ minimum: 1 }),
      contextSource: Type.Union(
        ["provider", "catalog", "fallback"].map((source) =>
          Type.Literal(source),
        ),
      ),
    }),
  ),
});
