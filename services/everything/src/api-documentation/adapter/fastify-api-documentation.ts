import swagger from "@fastify/swagger";
import type { FastifyInstance } from "fastify";
import type { ApiDocumentationPublisher } from "../interface/api-documentation.js";
import type { ApiDefinition } from "../model/api-documentation.js";
import { Type } from "typebox";
import { errorResponse } from "../../http/schema/http-response.js";

/** Documentation for a request body read as raw bytes in each of the route's `consumes` types. */
const rawBody = Type.String({
  format: "binary",
  description: "The raw bytes, sent with one of the listed content types.",
});

/** Reflect routes in the authenticated scope before its controllers register any endpoints. */
export async function registerApiDocumentation(
  app: FastifyInstance,
  publisher: ApiDocumentationPublisher,
  sessionCookieName: string,
): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: "3.0.3",
      info: {
        title: "Everything API",
        version: "1.0.0",
        description:
          "Generated from the running service's registered authenticated routes and JSON schemas. Apps request the everything-api capability. Their backend receives EVERYTHING_API_URL, EVERYTHING_TOKEN_URL, EVERYTHING_CLIENT_ID, and EVERYTHING_CLIENT_SECRET. POST grant_type=client_credentials, client_id, and client_secret as application/x-www-form-urlencoded to EVERYTHING_TOKEN_URL, then use the returned access_token as Authorization: Bearer under EVERYTHING_API_URL. Keep credentials and tokens on the backend. App tokens act as the app owner where permitted. Some operations require the signed-in owner's browser. Only add teammate-thread-reset alongside everything-api when the user asks for app-driven resets. The running backend can then repeatedly clear the main chat history and model context of any of the owner's teammates. To remove reset access, redeploy without teammate-thread-reset in the replacement capability list. An app's APP_API_KEY only lets external callers reach that app on the app origin. These routes never accept it. Each endpoint enforces ownership. Workspaces and worker settings are installation-wide. Browser sign-in, OAuth callbacks, health probes, and internal service routes are outside this definition. Expected errors return {code, message}.",
      },
      servers: [
        {
          url: "/",
          description:
            "Use the app backend's EVERYTHING_API_URL as the base URL.",
        },
      ],
      components: {
        securitySchemes: {
          bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
          browserSession: {
            type: "apiKey",
            in: "cookie",
            name: sessionCookieName,
            description:
              "A signed-in browser session. Changes require Everything’s exact origin.",
          },
        },
      },
      security: [{ bearerAuth: [] }],
    },
    /** Preserve route schemas and document the common error envelope without changing serialization. */
    transform({ schema, url }) {
      return {
        url,
        schema: {
          ...schema,
          // Raw-body routes declare their media types without a JSON schema, which would reject a Buffer.
          ...(schema?.consumes && !schema.body ? { body: rawBody } : {}),
          response: {
            default: errorResponse,
            ...(schema?.response as Record<string, unknown> | undefined),
          },
        },
      };
    },
  });
  app.addHook("onReady", async () => {
    publisher.publish(app.swagger() as ApiDefinition);
  });
}
