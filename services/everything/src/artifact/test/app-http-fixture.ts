import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import {
  everythingAppAudience,
  everythingAppClaims,
  everythingAppClientId,
} from "@everything/artifact-contracts/everything-api";
import { createKeycloakTokenVerifier } from "@everything/security/keycloak";
import { ApiDocumentationService } from "../../api-documentation/service/api-documentation-service.js";
import {
  createHttpApplication,
  type HttpDependencies,
} from "../../application/factory/http-application.js";
import { appClientIdentity } from "../../identity/service/app-identity.js";
import { TelemetryQueryService } from "../../telemetry/service/telemetry-query-service.js";
import { HttpArtifactGateway } from "../adapter/http-artifact-gateway.js";
import { ArtifactLibraryService } from "../service/artifact-library-service.js";

import { CredentialGrants } from "../../credential/service/credential-grants.js";
import { noCredentialGrants } from "../../credential/test/credential-fixture.js";

export const publicOrigin = "https://everything.test";
export const issuer = `${publicOrigin}/auth/realms/everything`;
const audience = "everything-api";
export const appId = "89bb2d67-090d-405a-84f8-880d9231c9c2";
export const sessionCookie = "__Host-everything-session";

/** The signing key of the test identity provider; tokens are verified exactly as in production. */
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});

/** Sign an RS256 access token, as Keycloak issues one, with the given client and extra claims. */
export function accessToken(
  subject: string,
  client: string,
  claims: Record<string, unknown> = {},
): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", kid: "test-key", typ: "JWT" })}.${encode(
    {
      sub: subject,
      iss: issuer,
      aud: audience,
      azp: client,
      typ: "Bearer",
      iat: now,
      exp: now + 300,
      ...claims,
    },
  )}`;
  const signature = createSign("RSA-SHA256")
    .update(unsigned)
    .sign(privateKey)
    .toString("base64url");
  return `${unsigned}.${signature}`;
}

/** The owner's own sign-in token, which the browser session holds on the server. */
export const ownerToken = accessToken("owner", "everything-web");
/** Another person's sign-in token. */
const otherToken = accessToken("other-owner", "everything-web");
/** A provisioned token of one of the owner's apps; it acts as the owner everywhere else. */
export const appToken = accessToken(
  "service-account-app",
  everythingAppClientId(appId),
  {
    [everythingAppClaims.owner]: "owner",
    [everythingAppClaims.app]: appId,
  },
);
/** A test service account, such as the API suite's, which owns its own resources. */
export const serviceToken = accessToken(
  "service-account-bruno",
  "everything-bruno",
);

/** Any use of an unrelated dependency fails the test. */
function unusedOperations<T>(): T {
  return new Proxy(
    {},
    {
      get: (_target, property) => () =>
        assert.fail(`App authorization tests invoked ${String(property)}`),
    },
  ) as T;
}

/** Serve the test provider's public key where the verifier fetches it, as Keycloak's JWKS does. */
async function keySet(context: TestContext): Promise<string> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        keys: [
          {
            ...publicKey.export({ format: "jwk" }),
            kid: "test-key",
            alg: "RS256",
            use: "sig",
          },
        ],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/certs`;
}

/** Exercise browser and app credentials through the production verifier, gateway and routes. */
export async function appHttpFixture(
  context: TestContext,
  fetcher: typeof fetch,
  conversations?: Pick<HttpDependencies["conversations"], "list" | "reset">,
) {
  const gateway = new HttpArtifactGateway(
    {
      url: "http://artifact:8081",
      hostUrl: "http://artifact:8080",
      publicAppsHostUrl: "http://public-apps:8082",
    },
    { token: async () => "service-token" },
    fetcher,
  );
  const dependencies: HttpDependencies = {
    apiDocumentation: new ApiDocumentationService(),
    verifier: createKeycloakTokenVerifier({
      issuer,
      audience: [audience, everythingAppAudience],
      jwksUrl: await keySet(context),
      resolveIdentity: appClientIdentity(gateway),
    }),
    sessions: {
      ...unusedOperations<HttpDependencies["sessions"]>(),
      /** Browser sessions hold their person's own token on the server. */
      resolve: async (handle) =>
        handle === "owner-session"
          ? {
              accessToken: ownerToken,
              profile: { subject: "owner", displayName: "Owner" },
            }
          : handle === "other-session"
            ? {
                accessToken: otherToken,
                profile: { subject: "other-owner", displayName: "Other" },
              }
            : undefined,
    },
    publicOrigin,
    chatGptRedirectUri: "http://127.0.0.1:8080/v1/providers/chatgpt/callback",
    keys: unusedOperations(),
    credentialGrants: new CredentialGrants(
      unusedOperations(),
      unusedOperations(),
      unusedOperations(),
      unusedOperations(),
    ),
    credentialRollouts: unusedOperations(),
    providers: unusedOperations(),
    models: unusedOperations(),
    agents: unusedOperations(),
    agentActivity: unusedOperations(),
    profiles: unusedOperations(),
    removal: unusedOperations(),
    conversations: conversations
      ? {
          ...unusedOperations<HttpDependencies["conversations"]>(),
          ...conversations,
        }
      : unusedOperations(),
    channels: unusedOperations(),
    attachments: unusedOperations(),
    subagents: unusedOperations(),
    updates: unusedOperations(),
    upgrades: unusedOperations(),
    artifacts: new ArtifactLibraryService(gateway, noCredentialGrants),
    workers: unusedOperations(),
    generalSettings: unusedOperations(),
    teammateOrder: unusedOperations(),
    workspaces: unusedOperations(),
    workspaceActivity: unusedOperations(),
    voice: unusedOperations(),
    voiceStreams: unusedOperations(),
    telemetry: new TelemetryQueryService(
      { enabled: false, retentionDays: 7 },
      null,
    ),
    readiness: async () => {},
  };
  const app = await createHttpApplication(dependencies);
  context.after(() => app.close());
  return app;
}

/** A same-origin request from the signed-in owner's Apps screen. */
export const browser = {
  cookie: `${sessionCookie}=owner-session`,
  origin: publicOrigin,
  "sec-fetch-site": "same-origin",
  "content-type": "application/json",
};
