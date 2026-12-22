import { Type } from "typebox";
import {
  artifactCapabilities,
  artifactVisibilities,
} from "@everything/artifact-contracts";

import { appCredentialResponse } from "../../key/schema/key-response.js";

const author = Type.Object({ id: Type.String(), name: Type.String() });

/** One app as its owner sees it, without deployment secrets or internal service addresses. */
export const artifactSummaryResponse = Type.Object({
  id: Type.String(),
  slug: Type.String(),
  kind: Type.Union([Type.Literal("static"), Type.Literal("dynamic")]),
  title: Type.String(),
  description: Type.String(),
  database: Type.Boolean(),
  capabilities: Type.Array(
    Type.Union(artifactCapabilities.map((value) => Type.Literal(value))),
    {
      description:
        "The current deployment’s requests. teammate-thread-reset also requires owner approval.",
    },
  ),
  threadResetPermission: Type.Optional(
    Type.Union([Type.Literal("pending"), Type.Literal("allowed")], {
      description:
        "Shown only for releases that requested thread resets. Only a running app with approval can use them.",
    }),
  ),
  credentials: Type.Array(appCredentialResponse),
  url: Type.String(),
  publicUrl: Type.String(),
  visibility: Type.Union(
    artifactVisibilities.map((value) => Type.Literal(value)),
  ),
  status: Type.Union(
    ["unpublished", "live", "stopped", "starting", "running", "failing"].map(
      (value) => Type.Literal(value),
    ),
  ),
  release: Type.Integer(),
  createdAt: Type.String(),
  updatedAt: Type.String(),
  createdBy: author,
  updatedBy: author,
});

/** The owner-visible app directory. */
export const artifactListResponse = Type.Object({
  artifacts: Type.Array(artifactSummaryResponse),
});

/** A link that signs the viewer into the separate app origin. */
export const artifactViewResponse = Type.Object({ url: Type.String() });

/** A dynamic app's API key, which external callers send in the X-Api-Key header. */
export const artifactApiKeyResponse = Type.Object({ apiKey: Type.String() });
