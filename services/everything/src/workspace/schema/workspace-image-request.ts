import { Type, type Static } from "typebox";
import { imageMediaTypes } from "../model/image-format.js";
import { workspaceImagePathMaxLength } from "../model/workspace-image-content.js";

/** Query strings are decoded once by Fastify; the file reader never decodes them again. */
export const workspaceImageQuery = Type.Object(
  {
    path: Type.String({ minLength: 1, maxLength: workspaceImagePathMaxLength }),
  },
  { additionalProperties: false },
);
export type WorkspaceImageQuery = Static<typeof workspaceImageQuery>;

/** Only successful responses carry raster bytes. Errors use the API's JSON envelope. */
export const workspaceImageResponse = {
  content: Object.fromEntries(
    imageMediaTypes.map((type) => [
      type,
      { schema: Type.String({ format: "binary" }) },
    ]),
  ),
};
